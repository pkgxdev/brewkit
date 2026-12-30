import { isArray, isPlainObject, isString } from "is-what"

// A url that names no version fetches the same source for every version, so a
// recipe whose versions move would publish old code under new numbers.
// `rolling: true` beside a url says upstream only offers an unversioned one.
export default function pinned_urls(yml: { versions?: unknown, distributable?: unknown }): string[] {
  // a literal list (`- 1.2.3`) doesn't move, a source (`github:`, `url:`) does
  const moving = [yml.versions].flat().some(isPlainObject)
  return moving ? visit(yml.distributable) : []
}

const templated = (x: unknown) => isString(x) && /\{\{\s*version\b/.test(x)

// a url, a `{ url }` or `{ git }` node, a mirror list, or a map keyed by platform
function visit(node: unknown): string[] {
  if (isString(node)) return templated(node) ? [] : [node]
  if (isArray(node)) return node.flatMap(visit)
  if (!isPlainObject(node) || node.rolling === true) return []

  const url = node.git ?? node.url
  if (!isString(url)) return Object.values(node).flatMap(visit)

  // for git it's the ref that picks the version
  if (node.git || url.startsWith("git")) {
    return templated(node.ref) ? [] : [`${url} (ref: ${node.ref})`]
  }
  return visit(url)
}
