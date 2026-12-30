import { assertEquals } from "deno/testing/asserts.ts"
import pinned_urls from "./pinned-urls.ts"

const moving = { github: "a/b" }
const fixed = "https://example.com/pkg-1.2.3.tar.gz"
const good = "https://example.com/pkg-{{version}}.tar.gz"
const check = (distributable: unknown, versions: unknown = moving) => pinned_urls({ versions, distributable })

Deno.test("flags a url that never names the version", () => {
  assertEquals(check({ url: fixed, "strip-components": 1 }), [fixed])
  assertEquals(check(fixed), [fixed])
  assertEquals(check([{ url: good }, { url: fixed }]), [fixed])
  assertEquals(check({ "linux/x86-64": { url: fixed }, "darwin/aarch64": { url: good } }), [fixed])
  assertEquals(check({ url: fixed }, [moving, "1.0.0"]), [fixed])
  assertEquals(check({ linux: [{ url: good }, fixed], darwin: { url: good } }), [fixed])
  assertEquals(check({ url: { linux: fixed, darwin: good } }), [fixed])
})

Deno.test("flags a git ref that never names the version", () => {
  const url = "git+https://example.com/pkg"
  assertEquals(check({ url, ref: "main" }), [`${url} (ref: main)`])
  assertEquals(check({ url, ref: "v{{version}}" }), [])
  assertEquals(check({ git: "https://example.com/pkg", ref: "${{version.tag}}" }), [])
})

Deno.test("passes what can't ship the wrong version", () => {
  assertEquals(check({ url: good }), [])
  assertEquals(check({ url: "https://example.com/{{ version.major }}/x.tar.gz" }), [])
  assertEquals(check({ url: fixed, rolling: true }), [])
  assertEquals(check({ url: fixed }, ["1.2.3"]), [])
  assertEquals(check({ url: fixed }, [1, 2]), [])
  assertEquals(check(undefined), [])
  assertEquals(check(null), [])
})
