import { assertEquals } from "deno/testing/asserts.ts"
import load_env from "./load-env.ts"

// stands in for pkgx: prints an environment, or fails with nothing on stdout
async function run(pkgx: string) {
  const script = `set -eo pipefail\n${load_env(pkgx, "+x")}\necho "ran A=$A leaked=$(env | grep -c brewkit_env)"`
  const { code, stdout } = await new Deno.Command("bash", { args: ["-c", script], stderr: "null" }).output()
  return [code, new TextDecoder().decode(stdout).trim()]
}

Deno.test("a failing pkgx stops the script", async () => {
  assertEquals(await run("false"), [1, ""])
})

Deno.test("exports what pkgx prints and nothing of its own", async () => {
  assertEquals(await run("printf 'A=1\\n%.0s'"), [0, "ran A=1 leaked=0"])
})
