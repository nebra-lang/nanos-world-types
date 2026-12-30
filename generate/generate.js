#!/usr/bin/env node
'use strict';

// Reads the nanos-world api JSON specs from ../api/ and emits a single
// declaration file at ../src/nanos-world.d.neb. Everything lives at the
// top level so the Nebra compiler's ResolveLibsPass auto-discovers it when
// the package is installed via `nebra add github:...`.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const API_DIR = path.join(ROOT, 'api');
const OUT_PATH = path.join(ROOT, 'src', 'nanos-world.d.neb');

const NEBRA_KEYWORDS = new Set([
    'abstract', 'and', 'async', 'await', 'break', 'case', 'class', 'constructor',
    'declare', 'do', 'else', 'elseif', 'end', 'enum', 'export', 'extends', 'false',
    'for', 'from', 'function', 'goto', 'if', 'implements', 'import', 'in',
    'interface', 'local', 'match', 'module', 'new', 'nil', 'not', 'or', 'override',
    'protected', 'repeat', 'return', 'static', 'then', 'true', 'until', 'when',
    'while',
]);

const PRIMITIVE_MAP = {
    'integer': 'number', 'int': 'number', 'long': 'number',
    'float': 'number', 'double': 'number', 'number': 'number',
    'boolean': 'boolean', 'bool': 'boolean',
    'string': 'string', 'str': 'string',
    'table': 'any', 'function': 'function', 'callback': 'function',
    'any': 'any', 'void': 'nil', 'nil': 'nil',
};

// Asset-path "types" exposed by the nanos docs are really just strings.
const STRING_ALIASES = /(Path|Asset|Engine|Permission|Authority)$/;

// nanos's per-member `authority` field maps onto Nebra's @side annotation:
//   - "server" / "client" → matching side
//   - "both"              → `shared` (Nebra models shared as its own bit, not the union of client+server)
//   - "both-net-authority-first" → also shared (still callable on both, just with auth precedence)
//   - "authority" / "network-authority" → null (ambiguous - whoever owns the entity);
//     members carrying this stay unannotated so they remain reachable.
const AUTHORITY_TO_SIDE = {
    'server': 'server',
    'client': 'client',
    'both': 'shared',
    'both-net-authority-first': 'shared',
    'authority': null,
    'network-authority': null,
};

function authoritySide(authority) {
    if (authority == null || authority === '') return null;
    if (!(authority in AUTHORITY_TO_SIDE)) return null;
    return AUTHORITY_TO_SIDE[authority];
}

// Emits an indented `@side(...)` line for an authority, or empty string when
// authority is missing / ambiguous (leaves the member as unrestricted "any").
function memberSideLine(indent, authority) {
    const side = authoritySide(authority);
    return side ? `${indent}@side(${side})\n` : '';
}

// Picks the side label to put on the class declaration itself. Returns a side
// string only when EVERY recorded authority on the class collapses to the same
// bucket - so a class whose top-level + every member is `server` (e.g.
// Database) ends up with `@side(server)` on the class, making `new Database(...)`
// from a client file a side error. Mixed classes (Player has both/server/client
// methods) get no class-level annotation and stay reachable as a type.
//
// A class nanos lists as `client` does not exist on the server at all, whatever its members say.
function pickClassSide(klass) {
    if (klass.authority === 'client') return 'client';
    const authorities = [];
    if (klass.authority) authorities.push(klass.authority);
    for (const k of ['functions', 'static_functions', 'constructors', 'operators', 'properties', 'static_properties']) {
        for (const m of klass[k] || []) {
            if (m && m.authority) authorities.push(m.authority);
        }
    }
    const sides = new Set();
    for (const a of authorities) {
        const mapped = authoritySide(a);
        if (mapped === null) return null;       // ambiguous (authority / network-authority)
        sides.add(mapped);
    }
    if (sides.size !== 1) return null;
    return [...sides][0];
}

function loadJson(rel) {
    return JSON.parse(fs.readFileSync(path.join(API_DIR, rel), 'utf8'));
}

function safeIdent(name) {
    if (!name) return '_';
    let n = String(name).replace(/\.\.\.$/, '').trim();
    n = n.replace(/[^A-Za-z0-9_]/g, '_');
    if (/^[0-9]/.test(n)) n = '_' + n;
    if (NEBRA_KEYWORDS.has(n)) return n + '_';
    return n || '_';
}

// Populated by collectKnownTypes() before any emission happens.
const KNOWN_TYPES = new Set();

function mapType(raw) {
    if (raw === undefined || raw === null || raw === '') return 'any';
    const t = String(raw).trim();

    if (t.includes('|')) {
        return t.split('|').map(s => mapType(s.trim())).join(' | ');
    }
    if (t.endsWith('?')) return mapType(t.slice(0, -1)) + '?';
    if (t.endsWith('[]')) return mapType(t.slice(0, -2)) + '[]';

    const lower = t.toLowerCase();
    if (PRIMITIVE_MAP[lower] !== undefined) return PRIMITIVE_MAP[lower];

    // Known declared type - keep as-is. CRITICAL: this MUST come before the
    // STRING_ALIASES regex check, otherwise enums like `DatabaseEngine` get
    // swallowed by the `*Engine` rule and emitted as `string` instead of the
    // real enum, breaking type-checked constructor / parameter signatures.
    if (KNOWN_TYPES.has(t)) return t;

    if (STRING_ALIASES.test(t)) return 'string';

    // Unknown identifier (e.g. Text3DAlignCamera referenced in Text3D.json
    // but never declared) - fall back to `any` so the generated file stays
    // well-formed.
    return 'any';
}

// The type of a parameter, a return value or an entry of a table. A table whose entries are
// documented becomes a structure type, and a callback whose parameters are documented a function
// type; an entry with a default value can be left out. A table documented with `...` has further
// entries nobody lists, so it stays `any`.
function valueType(value) {
    const raw = String(value.type || '').trim();
    const properties = value.table_properties || [];
    const isComplete = properties.every(property => property.name && property.name !== '...');
    if (properties.length > 0 && isComplete && /^table(\[\])?\??$/.test(raw)) {
        const suffix = raw.slice('table'.length);
        return `{ ${properties.map(structureField).join(', ')} }${suffix}`;
    }
    if (value.function_parameters && raw === 'function') return callbackType(value.function_parameters);
    return mapType(raw);
}

function structureField(property) {
    const optional = property.name.endsWith('?') || 'default' in property;
    let type = valueType(property);
    if (optional && !type.endsWith('?')) type += '?';
    const name = property.name.replace(/\?$/, '');
    return `${/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !NEBRA_KEYWORDS.has(name) ? name : `[${JSON.stringify(name)}]`}: ${type}`;
}

// The contracts describing the tables the functions of the current declaration take, by name.
// A contract rejects an entry it does not have, which finds a misspelled option.
const CONTRACTS = new Map();

function pascalCase(name) {
    return String(name).split(/[^A-Za-z0-9]+/).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');
}

// The type of a parameter. A table whose entries are documented is described by a contract named
// after the function taking it, such as `CharacterPlayAnimationOptions`.
function parameterType(parameter, owner) {
    const type = valueType(parameter);
    if (!type.startsWith('{')) return type;

    const suffix = pascalCase(parameter.name);
    const name = owner.endsWith(suffix) ? owner : owner + suffix;
    const fields = parameter.table_properties.map(property => {
        const doc = emitDoc('    ', property.description);
        const isOptional = property.name.endsWith('?') || 'default' in property;
        const fieldName = property.name.replace(/\?$/, '');
        const fieldType = parameterType({ ...property, name: fieldName }, name);
        return `${doc}    ${fieldName}: ${fieldType}${isOptional && !fieldType.endsWith('?') ? '?' : ''}`;
    });
    CONTRACTS.set(name, [`declare contract ${name}`, ...fields, 'end'].join('\n'));
    return name + type.slice(type.lastIndexOf('}') + 1);
}

// A declaration, below the contracts its functions take.
function withContracts(declaration) {
    const contracts = [...CONTRACTS.values()];
    CONTRACTS.clear();
    return [...contracts, declaration].join('\n\n');
}

function callbackType(parameters) {
    const types = parameters.map(parameter => {
        const raw = String(parameter.type);
        if (raw.endsWith('...')) return `...${mapType(raw.slice(0, -3))}`;
        const type = valueType(parameter);
        return parameter.name.endsWith('?') && !type.endsWith('?') ? `${type}?` : type;
    });
    return `((${types.join(', ')}) -> any)`;
}

function collectKnownTypes(index) {
    for (const section of ['Classes', 'StaticClasses', 'Structs', 'UtilityClasses']) {
        for (const name of Object.keys(index[section] || {})) {
            KNOWN_TYPES.add(name);
        }
    }
    const enums = loadJson('Enums.json');
    for (const name of Object.keys(enums)) KNOWN_TYPES.add(name);
}

function cleanDesc(raw) {
    if (!raw) return '';
    return String(raw)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/?code>/gi, '`')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/\r/g, '')
        .trim();
}

function emitDoc(indent, desc) {
    const cleaned = cleanDesc(desc);
    if (!cleaned) return '';
    return cleaned.split('\n')
        .map(l => `${indent}--- ${l.trim()}`)
        .join('\n') + '\n';
}

// The LuaCATS doc of a function: its description, then a @param line per described
// parameter and a @return line per described return value.
function emitSignatureDoc(indent, fn, owner) {
    const lines = [];
    const doc = emitDoc(indent, fn.description || fn.description_long);
    if (doc) lines.push(doc.trimEnd());

    for (const p of fn.parameters || []) {
        const description = cleanDesc(p.description).replace(/\n+/g, ' ');
        if (!description) continue;
        const name = (p.name || '').endsWith('...') ? '...' : safeIdent(p.name);
        lines.push(`${indent}--- @param ${name} ${parameterType(p, owner)} ${description}`);
    }

    for (const r of fn.return || []) {
        const description = cleanDesc(r.description).replace(/\n+/g, ' ');
        if (!description) continue;
        lines.push(`${indent}--- @return ${valueType(r)} ${description}`);
        lines.push(...propertyDocs(indent, r));
    }

    return lines.join('\n');
}

// One line per documented entry of a table, below the return value it describes.
function propertyDocs(indent, value) {
    return (value.table_properties || [])
        .filter(property => property.name && cleanDesc(property.description))
        .map(property => `${indent}--- - ${property.name}: ${cleanDesc(property.description).replace(/\n+/g, ' ')}`);
}

function paramSignature(params, owner) {
    if (!params || params.length === 0) return '';
    return params.map(p => {
        const isVariadic = (p.name || '').endsWith('...');
        if (isVariadic) {
            return `...: ${mapType(p.type)}`;
        }
        let t = parameterType(p, owner);
        const optional = 'default' in p;
        if (optional && !t.endsWith('?')) t += '?';
        return `${safeIdent(p.name)}: ${t}`;
    }).join(', ');
}

function returnSignature(ret) {
    if (!ret || ret.length === 0) return 'nil';
    if (ret.length === 1) return valueType(ret[0]);
    return '(' + ret.map(valueType).join(', ') + ')';
}

function emitFunction(indent, fn, { owner, isStatic = false, inModule = false, keyword = 'function', events = null }) {
    const out = [];
    const signature = owner + pascalCase(fn.name);
    const doc = emitSignatureDoc(indent, fn, signature);
    if (doc) out.push(doc);

    const sideLine = memberSideLine(indent, fn.authority);
    if (sideLine) out.push(sideLine.trimEnd());

    const prefix = inModule ? '' : (isStatic ? 'static ' : '');
    out.push(`${indent}${prefix}${keyword} ${safeIdent(fn.name)}${functionSignature(fn, events, signature)}`);
    return out.join('\n');
}

// The parameter list and return type of a function. Subscribe of a type with events takes
// the name of one of them and a callback typed by the event it names.
function functionSignature(fn, events, owner) {
    if (events && fn.name === 'Subscribe') {
        return `<K extends keyof ${events}>(event_name: K, callback: ${events}[K]): function`;
    }
    return `(${paramSignature(fn.parameters, owner)}): ${returnSignature(fn.return)}`;
}

// The name of the interface holding the events of a type.
function eventsInterfaceName(typeName) {
    return `${typeName}Events`;
}

// The events a class receives: those of every type it descends from, then its own, a later
// declaration of an event replacing an earlier one.
function collectEvents(klass, index, seen = new Set()) {
    const events = new Map();
    if (seen.has(klass.name)) return events;
    seen.add(klass.name);

    for (const parent of klass.inheritance || []) {
        const file = (index.Classes || {})[parent];
        if (!file) continue;
        for (const [name, event] of collectEvents(loadJson(`Classes/${file}`), index, seen)) events.set(name, event);
    }
    for (const event of klass.events || []) events.set(event.name, event);
    return events;
}

// The callback type of an event, with the `self` it passes typed as the type subscribed on.
// An event whose callback may return a value, such as one that cancels it, takes it
// optionally; any other callback may return anything, which nanos ignores.
function eventCallbackType(event, selfType) {
    const args = (event.arguments || []).map((argument, i) =>
        i === 0 && argument.name === 'self' ? selfType : valueType(argument));
    const returned = (event.return || [])[0];
    let ret = 'any';
    if (returned) {
        ret = valueType(returned);
        if (ret !== 'any' && !ret.endsWith('?')) ret += '?';
    }
    return `(${args.join(', ')}) -> ${ret}`;
}

// The interface holding one field per event of a type, each typed as its callback, which
// Subscribe takes its event names and callback types from.
function emitEventsInterface(typeName, events, selfType) {
    const out = [`declare interface ${eventsInterfaceName(typeName)}`];
    for (const event of events.values()) {
        const doc = emitSignatureDoc('    ', { description: event.description, parameters: event.arguments, return: event.return }, typeName + pascalCase(event.name));
        if (doc) out.push(doc);
        const name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(event.name) ? event.name : JSON.stringify(event.name);
        out.push(`    ${name}: ${eventCallbackType(event, selfType)}`);
    }
    out.push('end');
    return out.join('\n');
}

// The Subscribe a class or mixin redeclares so that, on it, it takes its own events,
// inherited ones included, rather than only those of Entity.
function emitEventFunctions(indent, base, events, owner, { keyword = 'function', withStatic = false } = {}) {
    const out = [];
    for (const fn of base.functions || []) {
        if (fn.name === 'Subscribe') out.push(emitFunction(indent, fn, { owner, keyword, events }));
    }
    if (!withStatic) return out;
    for (const fn of base.static_functions || []) {
        if (fn.name === 'Subscribe') out.push(emitFunction(indent, fn, { owner, isStatic: true, events }));
    }
    return out;
}

// A class nanos lists as `server` or `client` can only be spawned there, while its type and its
// other members stay reachable from the other side.
function emitConstructor(indent, ctor, className, authority) {
    const out = [];
    const owner = className + pascalCase((ctor.name || '').replace(/(Default )?Constructor$/, ''));
    const doc = emitSignatureDoc(indent, ctor, owner);
    if (doc) out.push(doc);
    const side = authoritySide(ctor.authority || authority);
    const sideLine = side && side !== 'shared' ? memberSideLine(indent, side) : '';
    if (sideLine) out.push(sideLine.trimEnd());
    out.push(`${indent}constructor(${paramSignature(ctor.parameters, owner)})`);
    return out.join('\n');
}

// nanos describes operators with a __metamethod name AND a symbol. We emit the
// symbol form because that's what `operator + (rhs: T): R` in Nebra expects. The
// compiler re-derives the metamethod name from the symbol + arity.
const META_TO_SYM = {
    __add: '+', __sub: '-', __mul: '*', __div: '/', __idiv: '//',
    __mod: '%', __pow: '^', __concat: '..',
    __eq: '==', __lt: '<', __le: '<=',
    __unm: '-', __len: '#',
};
const UNARY_METAS = new Set(['__unm', '__len']);

function emitOperator(indent, op) {
    // Only emit operators Nebra's grammar supports. Skip __tostring, __index,
    // __call, bitwise ops, etc. - they have no `operator <sym>` form in Nebra.
    const sym = META_TO_SYM[op.operator];
    if (!sym) return null;
    const isUnary = UNARY_METAS.has(op.operator);
    const rhsParam = isUnary || !op.rhs ? '' : `rhs: ${mapType(op.rhs)}`;
    const ret = op.return ? mapType(op.return) : 'any';
    const out = [];
    const doc = emitDoc(indent, op.description);
    if (doc) out.push(doc.trimEnd());
    const sideLine = memberSideLine(indent, op.authority);
    if (sideLine) out.push(sideLine.trimEnd());
    out.push(`${indent}operator ${sym} (${rhsParam}): ${ret}`);
    return out.join('\n');
}

function emitProperty(indent, prop, { isStatic = false } = {}) {
    const out = [];
    const doc = emitDoc(indent, prop.description);
    if (doc) out.push(doc.trimEnd());
    const sideLine = memberSideLine(indent, prop.authority);
    if (sideLine) out.push(sideLine.trimEnd());
    const prefix = isStatic ? 'static ' : '';
    out.push(`${indent}${prefix}${safeIdent(prop.name)}: ${mapType(prop.type)}`);
    return out.join('\n');
}

// nanos lists several bases per class (Character: Entity, Actor, Paintable,
// Damageable, Pawn). Nebra has single class inheritance, so the first base
// stays the `extends` parent and every type used as a *secondary* base is
// emitted as an interface the class `implements`. Filled by collectMixins().
const MIXINS = new Set();

// The API index and the Entity spec, whose Subscribe every type with events
// redeclares. Filled in main().
let API_INDEX = null;
let ROOT_SPEC = null;

// Every class descends from Entity, which stays a class so that `extends` and the
// annotations of its subclasses work. A mixin interface cannot extend a class, which
// would leave a mixin-typed value without Entity's instance methods - `weapon: Pickable`
// could not call `IsValid()`. Entity's instance members therefore live in an interface
// that both the Entity class and every mixin share.
const ROOT_CLASS = 'Entity';
const ROOT_INTERFACE = 'EntityBase';
const INHERITING_STATICS = new Set(['Inherit', 'GetInheritedClasses', 'GetParentClass', 'IsChildOf']);

// Reads every class spec and records the names that appear as a secondary
// base, which are exactly the types that have to become interfaces.
function collectMixins(index) {
    for (const [, file] of Object.entries(index.Classes || {})) {
        const klass = loadJson(`Classes/${file}`);
        for (const parent of (klass.inheritance || []).slice(1)) MIXINS.add(parent);
    }
}

// The bases of `klass` that are themselves mixins, in declaration order.
function mixinBases(klass) {
    return (klass.inheritance || []).filter(p => MIXINS.has(p));
}

// The interfaces a mixin extends: its mixin bases, plus the shared Entity
// interface in place of the Entity class it nominally descends from.
function mixinInterfaceBases(klass) {
    const bases = (klass.inheritance || [])
        .map(p => (p === ROOT_CLASS ? ROOT_INTERFACE : p))
        .filter(p => p === ROOT_INTERFACE || MIXINS.has(p));
    return [...new Set(bases)];
}

// Emits the interface holding Entity's instance members, which the Entity
// class implements and every mixin extends.
function emitRootInterface(klass) {
    const out = [];
    const events = eventsInterfaceName(klass.name);
    out.push(`declare interface ${ROOT_INTERFACE}`);
    for (const p of klass.properties || []) out.push(emitProperty('    ', p));
    for (const f of klass.functions || []) out.push(emitFunction('    ', f, { owner: klass.name, keyword: 'method', events }));
    out.push('end');
    return out.join('\n');
}

function ancestors(name, index) {
    const file = (index.Classes || {})[name];
    const parents = file ? loadJson(`Classes/${file}`).inheritance || [] : [];
    return new Set(parents.flatMap(parent => [parent, ...ancestors(parent, index)]));
}

// The method an entity has only if it is a `mixin`. nanos world has no class to ask IsA for, so
// this is how `value is Pawn` finds out. Of several, the longest name is the least likely to be
// one a package gives a method of its own.
function distinguishingMethod(mixin, index) {
    const own = ancestors(mixin.name, index);
    const foreign = new Set();
    for (const name of Object.keys(index.Classes || {})) {
        const isRelated = name === mixin.name || ancestors(name, index).has(mixin.name);
        if (isRelated && !own.has(name)) continue;
        for (const fn of loadJson(`Classes/${index.Classes[name]}`).functions || []) foreign.add(fn.name);
    }
    return (mixin.functions || [])
        .filter(fn => authoritySide(fn.authority) === 'shared' && !foreign.has(fn.name))
        .map(fn => fn.name)
        .sort((a, b) => b.length - a.length)[0];
}

// A mixin carries instance methods only - no constructor, no statics, no
// operators - so it maps onto a `declare interface` one to one.
function emitMixinInterface(klass) {
    const out = [];
    const events = collectEvents(klass, API_INDEX);
    if (events.size > 0) {
        out.push(emitEventsInterface(klass.name, events, klass.name));
        out.push('');
    }

    const doc = emitDoc('', klass.description);
    if (doc) out.push(doc.trimEnd());

    const classSide = pickClassSide(klass);
    if (classSide) out.push(`@side(${classSide})`);

    const bases = mixinInterfaceBases(klass);
    const method = distinguishingMethod(klass, API_INDEX);
    if (method) out.push(`@overrideIs('${isEntity} and $value.${method} ~= nil')`);

    let header = `declare interface ${klass.name}`;
    if (bases.length > 0) header += ` extends ${bases.join(', ')}`;
    out.push(header);

    for (const p of klass.properties || []) out.push(emitProperty('    ', p));
    for (const f of klass.functions || []) out.push(emitFunction('    ', f, { owner: klass.name, keyword: 'method' }));
    if (events.size > 0) {
        const typed = eventsInterfaceName(klass.name);
        out.push(...emitEventFunctions('    ', ROOT_SPEC, typed, klass.name, { keyword: 'method' }));
    }

    out.push('end');
    return out.join('\n');
}

// nanos world has no global named Entity, only the classes descending from it, so its static
// functions are declared on each of them. Their types name that class rather than Entity:
// `Character.GetAll()` returns Characters. A class without a constructor, such as Player, is not
// part of the inheriting system.
function rootStatics(klass) {
    const own = new Set((klass.static_functions || []).map(f => f.name));
    const canBeInherited = (klass.constructors || []).length > 0;
    return (ROOT_SPEC.static_functions || [])
        .filter(f => f.name !== 'Subscribe' && !own.has(f.name))
        .filter(f => canBeInherited || !INHERITING_STATICS.has(f.name))
        .map(f => ({
            ...f,
            return: (f.return || []).map(value => ({ ...value, type: value.type.replace(ROOT_CLASS, klass.name) })),
        }));
}

function emitClass(klass) {
    if (MIXINS.has(klass.name)) return emitMixinInterface(klass);
    if (klass.name === ROOT_CLASS) return emitRootClass(klass);

    const out = [];
    const events = collectEvents(klass, API_INDEX);
    const descendsFromRoot = (klass.inheritance || []).length > 0;
    if (events.size > 0 && descendsFromRoot) {
        out.push(emitEventsInterface(klass.name, events, klass.name));
        out.push('');
    }

    const doc = emitDoc('', klass.description);
    if (doc) out.push(doc.trimEnd());

    // Nanos exposes every class as a plain global call: `Player(...)` not
    // `Player.new(...)`. Override Nebra's default `ClassName.new(args)` shape
    // so `new Player(...)` lowers to what the nanos loader expects. We only
    // emit this on classes with constructors - Base* classes (Entity, Actor,
    // ...) are abstract bases never directly instantiated, so they don't
    // need the override and would just clutter the output.
    if ((klass.constructors || []).length > 0) {
        out.push('@overrideCtor("$class($args)")');
    }

    // When every member of a class collapses to the same side (typical for
    // server-only classes like Database / VehicleWater, or client-only ones
    // like Canvas / Widget3D), tag the class itself. That makes the type -
    // and therefore `new ClassName(...)` and any reference to it - unreachable
    // from forbidden sides. Mixed classes (Player, Character, Entity bases)
    // stay unannotated so their type can still be passed around across sides
    // and individual server-only/client-only members are gated per-method.
    const classSide = pickClassSide(klass);
    if (classSide) out.push(`@side(${classSide})`);

    const parents = klass.inheritance || [];
    if (parents[0] === ROOT_CLASS) out.push(`@overrideIs('${isEntity} and $value:IsA($class)')`);

    let header = `declare class ${klass.name}`;
    if (parents.length > 0 && !MIXINS.has(parents[0])) {
        header += ` extends ${parents[0]}`;
    }
    const implemented = mixinBases(klass);
    if (implemented.length > 0) header += ` implements ${implemented.join(', ')}`;
    out.push(header);

    for (const c of klass.constructors || []) out.push(emitConstructor('    ', c, klass.name, classSide ? null : klass.authority));
    for (const p of klass.properties || []) out.push(emitProperty('    ', p));
    for (const p of klass.static_properties || []) out.push(emitProperty('    ', p, { isStatic: true }));
    for (const f of klass.functions || []) out.push(emitFunction('    ', f, { owner: klass.name }));
    for (const f of klass.static_functions || []) out.push(emitFunction('    ', f, { owner: klass.name, isStatic: true }));
    if (descendsFromRoot) {
        for (const f of rootStatics(klass)) out.push(emitFunction('    ', f, { owner: klass.name, isStatic: true }));
    }
    for (const op of klass.operators || []) {
        const line = emitOperator('    ', op);
        if (line) out.push(line);
    }
    if (events.size > 0 && descendsFromRoot) {
        out.push(...emitEventFunctions('    ', ROOT_SPEC, eventsInterfaceName(klass.name), klass.name, { withStatic: true }));
    }

    out.push('end');
    return out.join('\n');
}

const isEntity = '(type($value) == "table" or type($value) == "userdata") and $value.IsA ~= nil';

// The Entity class takes its instance members from the shared root interface it implements. It
// has no static members, and testing against it cannot name it: see rootStatics.
function emitRootClass(klass) {
    const out = [];
    out.push(emitEventsInterface(klass.name, collectEvents(klass, API_INDEX), klass.name));
    out.push('');
    out.push(emitRootInterface(klass));
    out.push('');

    const doc = emitDoc('', klass.description);
    if (doc) out.push(doc.trimEnd());

    const classSide = pickClassSide(klass);
    if (classSide) out.push(`@side(${classSide})`);

    out.push('@overrideInherit("$base.Inherit($name)", index = "index", newindex = "newindex")');
    out.push('@overrideCtor("$class($args)")');
    out.push(`@overrideIs('${isEntity}')`);
    out.push(`declare class ${klass.name} implements ${ROOT_INTERFACE}`);
    out.push('end');
    return out.join('\n');
}

function emitStaticClass(sc, { iface = null } = {}) {
    // Static class = singleton table. Modeled as an interface holding the
    // members + a `declare <name>: <Interface>` instance.
    const ifname = iface || `${sc.name}__Static`;
    const out = [];
    const hasSubscribe = (sc.static_functions || []).some(f => f.name === 'Subscribe');
    const events = hasSubscribe && (sc.events || []).length > 0 ? eventsInterfaceName(sc.name) : null;
    if (events) {
        out.push(emitEventsInterface(sc.name, new Map(sc.events.map(e => [e.name, e])), sc.name));
        out.push('');
    }

    const doc = emitDoc('', sc.description);
    if (doc) out.push(doc.trimEnd());

    // StaticClasses are singleton APIs - their top-level authority is the side
    // the whole API is reachable from. Both the wrapper interface AND the
    // declare-var binding get the same @side so the API is unreachable from
    // disallowed sides regardless of how it is referenced.
    const side = sc.authority ? AUTHORITY_TO_SIDE[sc.authority] : null;
    if (side) out.push(`@side(${side})`);

    out.push(`declare interface ${ifname}`);
    for (const p of sc.static_properties || []) out.push(emitProperty('    ', p));
    for (const f of sc.static_functions || []) {
        // Inside an interface, methods are written without the `function`
        // body - but Nebra supports `function name(...)` form for members of
        // declare interface, same as the stdlib uses. We also emit per-method
        // @side when the method's authority differs from the class default,
        // so e.g. Chat.* (top-level `both` ⇒ shared) still gates its
        // client-only / server-only methods.
        const signature = sc.name + pascalCase(f.name);
        const doc = emitSignatureDoc('    ', f, signature);
        if (doc) out.push(doc);
        const memberSide = memberSideLine('    ', f.authority);
        if (memberSide && authoritySide(f.authority) !== side) out.push(memberSide.trimEnd());
        out.push(`    function ${safeIdent(f.name)}${functionSignature(f, events, signature)}`);
    }
    out.push('end');
    if (side) out.push(`@side(${side})`);
    out.push(`declare ${safeIdent(sc.name)}: ${ifname}`);
    return out.join('\n');
}

// The number an enum member has in nanos world, written as `4`, `-1` or `1 << 2`.
function enumValue(raw) {
    const text = String(raw === undefined ? '' : raw).trim();
    const shift = /^(\d+)\s*<<\s*(\d+)$/.exec(text);
    if (shift) return Number(shift[1]) * 2 ** Number(shift[2]);
    return /^-?\d+$/.test(text) ? Number(text) : null;
}

function emitEnum(name, e) {
    const out = [];
    const doc = emitDoc('', e.description);
    if (doc) out.push(doc.trimEnd());
    out.push(`declare enum ${name}`);
    const members = e.enums || e.values || [];
    if (members.length === 0) {
        out.push('    _empty');
    } else {
        for (const m of members) {
            const key = safeIdent(m.key || m.name);
            const memberDoc = emitDoc('    ', m.description);
            if (memberDoc) out.push(memberDoc.trimEnd());
            const value = enumValue(m.value);
            out.push(value === null ? `    ${key}` : `    ${key} = ${value}`);
        }
    }
    out.push('end');
    return out.join('\n');
}

function section(title) {
    const bar = '-- ' + '='.repeat(72);
    return `${bar}\n-- ${title}\n${bar}\n`;
}

function main() {
    const index = loadJson('APIFiles.json');
    collectKnownTypes(index);
    collectMixins(index);
    API_INDEX = index;
    ROOT_SPEC = loadJson(`Classes/${index.Classes[ROOT_CLASS]}`);
    const parts = [];

    parts.push('-- Auto-generated from the nanos-world api JSON specs.');
    parts.push('-- Source: api/  (git submodule)  ·  Generator: generate/generate.js');
    parts.push('-- Do not edit by hand. Run `npm run generate` after bumping the submodule.');
    parts.push('');

    parts.push(section('Enums'));
    const enums = loadJson('Enums.json');
    for (const [name, e] of Object.entries(enums)) {
        parts.push(emitEnum(name, e));
        parts.push('');
    }

    parts.push(section('Structs'));
    for (const [, file] of Object.entries(index.Structs || {})) {
        parts.push(withContracts(emitClass(loadJson(`Structs/${file}`))));
        parts.push('');
    }

    parts.push(section('Classes'));
    for (const [, file] of Object.entries(index.Classes || {})) {
        parts.push(withContracts(emitClass(loadJson(`Classes/${file}`))));
        parts.push('');
    }

    parts.push(section('Utility classes'));
    for (const [, file] of Object.entries(index.UtilityClasses || {})) {
        parts.push(withContracts(emitStaticClass(loadJson(`UtilityClasses/${file}`))));
        parts.push('');
    }

    parts.push(section('Static classes'));
    for (const [, file] of Object.entries(index.StaticClasses || {})) {
        parts.push(withContracts(emitStaticClass(loadJson(`StaticClasses/${file}`))));
        parts.push('');
    }

    // Standard libraries (math/string/table) are intentionally skipped - they
    // are already covered by Nebra's built-in stdlib declarations.

    fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
    fs.writeFileSync(OUT_PATH, parts.join('\n'));

    const stat = fs.statSync(OUT_PATH);
    console.log(`Generated ${path.relative(ROOT, OUT_PATH)} (${(stat.size / 1024).toFixed(1)} KiB)`);
}

main();
