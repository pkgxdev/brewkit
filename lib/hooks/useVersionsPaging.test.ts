import { assert, assertEquals, assertRejects } from "deno/testing/asserts.ts"
import useGitHubAPI from "./useGitHubAPI.ts"
import useGitLabAPI from "./useGitLabAPI.ts"

/// answers every fetch from `reply`, returns the URLs asked for
async function stubbed(reply: (url: URL) => Response, body: () => Promise<void>) {
  const real = globalThis.fetch
  const token = Deno.env.get("GITHUB_TOKEN")
  const asked: URL[] = []
  globalThis.fetch = (input) => {
    const url = new URL(input.toString())
    asked.push(url)
    return Promise.resolve(reply(url))
  }
  Deno.env.set("GITHUB_TOKEN", "test")
  try {
    await body()
  } finally {
    globalThis.fetch = real
    token === undefined ? Deno.env.delete("GITHUB_TOKEN") : Deno.env.set("GITHUB_TOKEN", token)
  }
  return asked
}

function listing(names: string[], more: boolean, prerelease = false) {
  const headers: HeadersInit = more ? { link: `<https://example.com>; rel="next"` } : {}
  const json = names.map((name) => ({ name, tag_name: name, created_at: "2026-01-01", prerelease }))
  return new Response(JSON.stringify(json), { headers })
}

async function collect(versions: AsyncGenerator<{ version: string }>) {
  const rv: string[] = []
  for await (const { version } of versions) rv.push(version)
  return rv
}

const sources = {
  github: () => useGitHubAPI().getVersions({ user: "o", repo: "r", type: "releases" }),
  gitlab: () => useGitLabAPI().getVersions({ server: "gitlab.com", project: "o/r", type: "releases" }),
}

for (const [name, versions] of Object.entries(sources)) {
  Deno.test(`${name} releases: follows the Link header to the next page`, async () => {
    await stubbed(
      (url) => url.searchParams.get("page") == "1" ? listing(["2.0.0"], true) : listing(["1.0.0"], false),
      async () => assertEquals(await collect(versions()), ["2.0.0", "1.0.0"]),
    )
  })

  // prereleases count too, or a canary-heavy repo pages forever
  Deno.test(`${name} releases: stops after 1000`, async () => {
    const hundred = Array<string>(100).fill("1.0.0")
    const asked = await stubbed(
      (url) => {
        const page = Number(url.searchParams.get("page"))
        return listing(hundred, page < 30, page % 2 == 0)
      },
      async () => { await collect(versions()) },
    )
    assertEquals(asked.length, 10)
  })
}

Deno.test("github tags: an HTML error page reports the status", async () => {
  await stubbed(
    () => new Response("<html></html>", { status: 502, statusText: "Bad Gateway" }),
    async () => {
      const err = await assertRejects(() =>
        collect(useGitHubAPI().getVersions({ user: "o", repo: "r", type: "tags" }))
      )
      assert((err as Error).message.includes("502"), (err as Error).message)
    },
  )
})
