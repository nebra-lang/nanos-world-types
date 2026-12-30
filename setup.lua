-- Setup script for fresh nanos-world packages.
--
-- Usage:
--   nebra create https://raw.githubusercontent.com/nebra-lang/nanos-world-types/main/setup.lua my-package
--
-- Scaffolds the canonical nanos-world layout (Client / Server / Shared
-- folders, Package.toml manifest, nebra.toml with the right import rewriting
-- and `[sides]` config), installs `nanos-world-types` for types + event
-- annotations, and writes a tiny Index.neb in each side folder.

local function projectNameFromCwd()
    local cwd = project.cwd() or "."
    if cwd:sub(-1) == "/" then cwd = cwd:sub(1, -2) end
    local name = cwd:match("([^/\\]+)$") or "nanos-package"
    return (name:gsub("[^%w%-_]", "-"))
end

local projectName = projectNameFromCwd()
print("Scaffolding nanos-world package: " .. projectName)

------------------------------------------------------------
-- nebra.toml - Nebra build config
------------------------------------------------------------

project.writeConfig("nebra.toml", {
    name = projectName,
    version = "0.1.0",
    target = "5.4",
    source = "src",
    output = "out",
    -- nanos runs the generated Lua at runtime; declarations are for the
    -- types-only consumer side. Disable until the project ships its own
    -- library API.
    generate_declarations = false,
    runtime_export = "Package.Export(%name, %value)",
    dependencies = {
        ["nanos-world-types"] = "github:nebra-lang/nanos-world-types",
    },
    -- nanos-world-types ships its own annotations/ directory which is
    -- auto-discovered from `nebra_modules/`. No explicit entry needed here.
    code = {
        -- Nanos's loader uses `Package.Require("path/to/module.lua")` - the
        -- `.lua` suffix is required by the runtime. Nebra strips any `.neb`
        -- from the source path, then `import_extension` appends `.lua`.
        import_statement = 'Package.Require(%s)',
        import_extension = ".lua",
        import_path = "root",
        -- Annotation IR helpers use Lua's native 1-based indexing; keep the
        -- consumer side aligned so `array[1]` means "first element" the way
        -- a Lua dev expects.
        index_base = 1,
    },
    sides = {
        ["src/Client/**"] = { "client", "shared" },
        ["src/Server/**"] = { "server", "shared" },
        ["src/Shared/**"] = { "shared" },
    },
    assets = {
        -- Package.toml lives at the project root so it's not parsed as a
        -- Nebra source file. Copy it verbatim into the build output so the
        -- nanos loader finds it next to the compiled Lua.
        ["Package.toml"] = "Package.toml",
    },
})

------------------------------------------------------------
-- Package.toml - nanos-world package manifest
------------------------------------------------------------

local packageToml = [[
# nanos-world Package manifest. Reference:
# https://docs.nanos-world.com/docs/core-concepts/packages/packages-guide
#
# The section after [meta] sets the package type: [game_mode] here. Rename it to
# [script] for a script package (and drop compatible_maps), to [map] or to
# [loading_screen] for the other package types.

# vault configurations
[meta]
    # friendly name
    title =                 "%s"
    # contributors
    author =                ""
    # version
    version =               "0.1.0"

# game-mode configurations
[game_mode]
    # whether to force the custom map package to do not load
    force_no_map_package =  false
    # auto destroy all entities spawned by this package when it unloads
    auto_cleanup =          true
    # whether to load all level entities on client - only enable it if your package needs to use level static meshes entities
    load_level_entities =   false
    # the game version (major.minor) at the time this package was created, for granting compatibility between breaking changes
    compatibility_version = "1.177"
    # packages requirements
    packages_requirements = [

    ]
    # asset packs requirements
    assets_requirements = [

    ]
    # compatible maps - maps to be highlighted when starting a new game through main menu
    compatible_maps = [

    ]

# game-mode custom settings configurations
# those settings can be configured through new game menu, Config.toml and server command line
# and can be accessed through Server.GetCustomSettings() method from any package
[custom_settings]
]]

project.writeFile("Package.toml", packageToml:format(projectName))

------------------------------------------------------------
-- Folder scaffolds with stub Index.neb entries
------------------------------------------------------------

local function indexNebra(side)
    return ([[
-- %s-side entry point. Runs on the %s only.
-- nanos world loads this file itself, so other files cannot import from it. Put what they
-- share into modules next to it.

print("%s: %s loaded")
]]):format(side, side, side:lower(), projectName)
end

project.writeFile("src/Server/Index.neb", indexNebra("Server"))
project.writeFile("src/Client/Index.neb", indexNebra("Client"))
project.writeFile("src/Shared/Index.neb", indexNebra("Shared"))

------------------------------------------------------------
-- .gitignore (Nebra defaults + nanos build dirs)
------------------------------------------------------------

project.writeGitignore(".gitignore", { "Packages/", "Server/Logs/" })

------------------------------------------------------------
-- Install dependencies (pulls nanos-world-types into nebra_modules/)
------------------------------------------------------------

local installOk = project.installDeps(nil, false)
if not installOk then
    print()
    print("warning: `nebra install` failed. Run it manually once your network is up.")
end

------------------------------------------------------------
-- Done
------------------------------------------------------------

print()
print("Nanos-world package scaffolded:")
print("  src/Client/Index.neb    -- client-side entry")
print("  src/Server/Index.neb    -- server-side entry")
print("  src/Shared/Index.neb    -- shared / both")
print("  Package.toml            -- nanos manifest (copied to out/ via assets)")
print("  nebra.toml                -- Nebra build config (sides + Package.Require + annotations)")
print()
print("Next: `nebra build` to compile, then drop the `out/` folder into your nanos `Packages/<name>` dir.")
