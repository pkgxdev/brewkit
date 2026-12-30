// `eval "$(pkgx …)"` succeeds with nothing when pkgx fails, so capture it first
export default function load_env(pkgx: string, specs: string) {
  return [
    `brewkit_env="$(CLICOLOR_FORCE=1 ${pkgx} ${specs})" || exit $?`,
    `set -a`,
    `eval "$brewkit_env"`,
    `set +a`,
    `unset brewkit_env`,
  ].join("\n")
}
