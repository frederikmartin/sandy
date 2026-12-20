# Development tasks for sandy. Run `just` to see the list.
# mise supplies the pinned tools (see mise.toml).

set shell := ["bash", "-euo", "pipefail", "-c"]

# Show the list of recipes
default:
    @just --list

# Install the pinned tools and the locked dependencies
setup:
    mise install
    bun install --frozen-lockfile

# Run all checks: types, lint, shell scripts, unit tests
check: typecheck lint shellcheck test

# Check the TypeScript types
typecheck:
    bun x tsc --noEmit

# Check the format and lint rules
lint:
    bun x biome check .

# Fix the format and the safe lint findings
fmt:
    bun x biome check --write .

# Check all shell scripts that Git does not ignore
shellcheck:
    git ls-files -z --cached --others --exclude-standard -- '*.sh' | xargs -0 -r shellcheck

# Run the unit tests
test *args:
    bun test tests/unit {{ args }}

# Run the integration tests with a real microsandbox (needs the base snapshot: sandy build).
# SANDY_IT_CLAUDE=1 also runs one prompt with the real Claude token (uses your quota).
test-integration *args: build
    SANDY_MSB="$(mise which msb)" bun test tests/integration --timeout 300000 {{ args }}

# Build one binary at dist/sandy
build:
    bun build --compile --minify --sourcemap src/cli.ts --outfile dist/sandy

# Check the microsandbox host setup
doctor:
    msb doctor

# Remove the build output
clean:
    rm -rf dist
