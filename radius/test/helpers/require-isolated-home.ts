// Import this first in a test that can reach user state through product
// defaults, such as the chat database under ~/.radius. `pnpm test` gives every
// test process a throwaway HOME and RADIUS_HOME; running the file directly
// (`node --test`, an editor's run button) does not, and the test would then
// write into the real profile of whoever ran it. Refuse to run instead.
import { userInfo } from 'node:os'
import { resolve, sep } from 'node:path'

const realHome = resolve(userInfo().homedir)
const inRealHome = (path: string) => {
  const resolved = resolve(path)
  return resolved === realHome || resolved.startsWith(realHome + sep)
}

const home = process.env.HOME
const radiusHome = process.env.RADIUS_HOME
if (!home || !radiusHome || inRealHome(home) || inRealHome(radiusHome)) {
  throw new Error(
    'This test can write to ~/.radius. Run it with `pnpm test <file>`, which gives it a throwaway home, '
    + 'or set HOME and RADIUS_HOME to a temporary directory outside your home first. '
    + `(HOME=${home ?? '<unset>'}, RADIUS_HOME=${radiusHome ?? '<unset>'})`,
  )
}
