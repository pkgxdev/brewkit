import { assertEquals } from "deno/testing/asserts.ts"
import { Path } from "pkgx"
import { consolidate_lib64, relocate_deps } from "./fix-up.ts"

const opt = (s: string) => new Path(`/opt/${s}`)
const self = opt("example.org/v2.0.0")
const from = self.join("lib/pkgconfig")
const gcc = opt("gnu.org/gcc/v14.2.0")
const zlib = opt("zlib.net/v1.3.2")
const run = (text: string, deps = [gcc, zlib]) => relocate_deps(text, deps, self, from, "${pcfiledir}")
const up = "${pcfiledir}/../../../.."

Deno.test("relocate_deps", async test => {
  await test.step("only the leading installation prefix is replaced", () => {
    assertEquals(run("/opt/gnu.org/gcc/v14.2.0/opt/something/here"),
      `${up}/gnu.org/gcc/v14/opt/something/here`)
    assertEquals(run("-L/opt/gnu.org/gcc/v14.2.0/opt/zlib.net/v1.3.2"),
      `-L${up}/gnu.org/gcc/v14/opt/zlib.net/v1.3.2`)
  })

  await test.step("paths that are not dependencies are left alone", () => {
    for (const text of [
      "/opt/something/here",
      "/opt/gnu.org/make/v4.4.1/bin",
      "/opt/gnu.org/gcc/libstdcxx/v14.2.0/lib",
      "/usr/opt/zlib.net/v1.3.2",
      "${prefix}/opt/zlib.net/v1.3.2",
      "/opt/zlib.net/v1.3.2+brewing",
      "/opt/zlib.net/versions",
      // a flag only counts at the start of a token
      "-I/nested-L/opt/zlib.net/v1.3.2/include",
      // what a generator expression or placeholder expands to is a parent directory
      "$<INSTALL_PREFIX>/opt/zlib.net/v1.3.2",
      "<prefix>/opt/zlib.net/v1.3.2",
      '"${DESTDIR}"/opt/zlib.net/v1.3.2',
      '-I"${root}"/opt/zlib.net/v1.3.2',
    ]) {
      assertEquals(run(text), text)
    }
  })

  await test.step("flags, lists and quoting", () => {
    assertEquals(
      run(`libdir=/opt/zlib.net/v1.3.2/lib\nLibs: -L/opt/zlib.net/v1.3.2/lib -Wl,-rpath,/opt/gnu.org/gcc/v14.2.0/lib`),
      `libdir=${up}/zlib.net/v1/lib\nLibs: -L${up}/zlib.net/v1/lib -Wl,-rpath,${up}/gnu.org/gcc/v14/lib`)
    assertEquals(
      run(`"/opt/zlib.net/v1.3.2/include;$<LINK_ONLY:/opt/zlib.net/v1.3.2/lib/libz.so>"`),
      `"${up}/zlib.net/v1/include;$<LINK_ONLY:${up}/zlib.net/v1/lib/libz.so>"`)
    assertEquals(
      run("-I/opt/zlib.net/v1.3.2/lib/pkgconfig/../../include"),
      `-I${up}/zlib.net/v1/lib/pkgconfig/../../include`)
  })

  await test.step("quotes that open a token", () => {
    for (const [open, close] of [['"', '"'], ["'", "'"], ['\\"', '\\"'], ['-I"', '"'], ['"-I', '"'], ['-DX="', '"']]) {
      assertEquals(run(`${open}/opt/zlib.net/v1.3.2${close}`), `${open}${up}/zlib.net/v1${close}`)
    }
  })

  await test.step("joined multi-letter path flags", () => {
    for (const flag of ["-isystem", "-iquote", "-idirafter", "-iframework", "-imacros", "-include"]) {
      assertEquals(run(`Cflags: ${flag}/opt/zlib.net/v1.3.2/include`), `Cflags: ${flag}${up}/zlib.net/v1/include`)
      const nested = `-I/nested${flag}/opt/zlib.net/v1.3.2`
      assertEquals(run(nested), nested)
    }
  })

  await test.step("other spellings of a version keep it, made relative", () => {
    assertEquals(run("-I/opt/zlib.net/v1/include"), `-I${up}/zlib.net/v1/include`)
    assertEquals(run("-I/opt/zlib.net/v1.3/include"), `-I${up}/zlib.net/v1.3/include`)
    assertEquals(run("-I/opt/zlib.net/v*/include"), `-I${up}/zlib.net/v*/include`)
    assertEquals(run("/opt/zlib.net/v1.3.20"), `${up}/zlib.net/v1.3.20`)
  })

  await test.step("odd versions and nested projects", () => {
    const deps = [opt("ijg.org/v9f"), opt("gnu.org/gcc/libstdcxx/v14.2.0"), gcc]
    assertEquals(run("/opt/ijg.org/v9f/lib", deps), `${up}/ijg.org/v9f/lib`)
    assertEquals(run("/opt/gnu.org/gcc/libstdcxx/v14.2.0/lib", deps), `${up}/gnu.org/gcc/libstdcxx/v14/lib`)
  })

  await test.step("other versions of the package itself are left alone", () => {
    const text = "/opt/example.org/v1.0.0/lib"
    assertEquals(run(text, [opt("example.org/v1.0.0")]), text)
  })

  await test.step("running twice changes nothing", () => {
    const once = run("-L/opt/zlib.net/v1.3.2/lib")
    assertEquals(run(once), once)
  })

  await test.step("no dependencies", () => {
    assertEquals(run("/opt/zlib.net/v1.3.2", []), "/opt/zlib.net/v1.3.2")
  })
})

function tree(files: Record<string, string>, links: Record<string, string> = {}) {
  const root = new Path(Deno.makeTempDirSync())
  for (const [name, text] of Object.entries(files)) {
    root.join(name).parent().mkdir("p")
    Deno.writeTextFileSync(root.join(name).string, text)
  }
  for (const [name, target] of Object.entries(links)) {
    root.join(name).parent().mkdir("p")
    Deno.symlinkSync(target, root.join(name).string)
  }
  return root
}
const read = (root: Path, name: string) => Deno.readTextFileSync(root.join(name).string)

Deno.test("consolidate_lib64", async test => {
  await test.step("subdirectories survive, and merge with lib's", () => {
    const root = tree({
      "lib/pkgconfig/a.pc": "a",
      "lib64/pkgconfig/openssl.pc": "openssl",
      "lib64/ossl-modules/legacy.so": "legacy",
      "lib64/libcrypto.so.3": "crypto",
    }, { "lib64/libcrypto.so": "libcrypto.so.3" })
    consolidate_lib64(root)
    assertEquals(Deno.readLinkSync(root.join("lib64").string), "lib")
    assertEquals(read(root, "lib/pkgconfig/a.pc"), "a")
    assertEquals(read(root, "lib/pkgconfig/openssl.pc"), "openssl")
    assertEquals(read(root, "lib/ossl-modules/legacy.so"), "legacy")
    assertEquals(read(root, "lib/libcrypto.so"), "crypto")
    Deno.removeSync(root.string, { recursive: true })
  })

  await test.step("links between lib and lib64 keep the real file", () => {
    const root = tree(
      { "lib/libz.so": "z", "lib64/engines/e.so": "e" },
      { "lib64/libz.so": "../lib/libz.so", "lib/engines": "../lib64/engines" })
    consolidate_lib64(root)
    assertEquals(read(root, "lib/libz.so"), "z")
    assertEquals(read(root, "lib/engines/e.so"), "e")
    Deno.removeSync(root.string, { recursive: true })
  })

  await test.step("a chain of links from lib through lib64 doesn't end in a loop", () => {
    const root = tree(
      { "libexec/foo.so.1": "foo" },
      { "lib64/foo.so": "../libexec/foo.so.1", "lib/foo.so": "../lib64/foo.so" })
    consolidate_lib64(root)
    assertEquals(read(root, "lib/foo.so"), "foo")
    Deno.removeSync(root.string, { recursive: true })
  })

  await test.step("a lib directory linking into lib64 keeps both sides' files", () => {
    // only fails if the target is listed before the link's name, and listing
    // order varies by filesystem, so try a spread of names
    for (const real of ["a-real", "m-real", "z-real", "pc", "pc1", "pc2", "pc3", "pc4"]) {
      const root = tree(
        { [`lib64/${real}/a.pc`]: "a", "lib64/pkgconfig/b.pc": "b" },
        { "lib/pkgconfig": `../lib64/${real}` })
      consolidate_lib64(root)
      assertEquals(read(root, "lib/pkgconfig/a.pc"), "a")
      assertEquals(read(root, "lib/pkgconfig/b.pc"), "b")
      Deno.removeSync(root.string, { recursive: true })
    }
  })

  await test.step("one directory linking to the other is left alone", () => {
    for (const [dir, link] of [["lib", "lib64"], ["lib64", "lib"]]) {
      const root = tree({ [`${dir}/pkgconfig/a.pc`]: "a" }, { [link]: dir })
      consolidate_lib64(root)
      assertEquals(read(root, "lib/pkgconfig/a.pc"), "a")
      assertEquals(read(root, "lib64/pkgconfig/a.pc"), "a")
      Deno.removeSync(root.string, { recursive: true })
    }
  })
})
