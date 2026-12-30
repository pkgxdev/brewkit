import { assert } from "deno/testing/asserts.ts"

const repo = new URL("..", import.meta.url).pathname

// the version source can't be reached, as when upstream is down
const recipe = `
distributable:
  url: https://unreachable.invalid/{{version}}.tar.gz
versions:
  url: https://unreachable.invalid/
  match: /\\d+\\.\\d+\\.\\d+/
provides:
  - bin/foo
`

Deno.test("audits an exact version without asking upstream for versions", async () => {
  const tmp = await Deno.makeTempDir()
  try {
    await Deno.mkdir(`${tmp}/pantry/projects/example.test`, { recursive: true })
    await Deno.writeTextFile(`${tmp}/pantry/projects/example.test/package.yml`, recipe)
    // four parts, as openjdk has
    const bin = `${tmp}/pkgx/example.test/v1.2.3.4/bin`
    await Deno.mkdir(bin, { recursive: true })
    await Deno.writeTextFile(`${bin}/foo`, "#!/bin/sh\n", { mode: 0o755 })

    const { success, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", "--config", `${repo}deno.jsonc`, `${repo}audit/audit.ts`, "example.test=1.2.3.4"],
      env: { PKGX_PANTRY_DIR: `${tmp}/pantry`, PKGX_PANTRY_PATH: `${tmp}/pantry`, PKGX_DIR: `${tmp}/pkgx` },
    }).output()
    assert(success, new TextDecoder().decode(stderr))
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})
