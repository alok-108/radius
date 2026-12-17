import { fileURLToPath, URL } from 'node:url'
import { buildInventory } from '../../scripts/lib/test-inventory.mjs'
import { buildRadiusViteAliases, RADIUS_VITE_DEDUPE, RADIUS_VITE_RESOLVE_EXTENSIONS } from '../../build/radius-vite-aliases.ts'
const root = fileURLToPath(new URL('../../../', import.meta.url))
export default {
  root,
  // Match Vite's production JSX runtime, including shared brand icons.
  esbuild: { jsx: 'automatic' },
  // Exercise the same shared renderers and UI adapters as the Radius build.
  resolve: {
    alias: buildRadiusViteAliases({
      rootDir: `${root}/radius`, packagesDir: `${root}/packages`,
      stubsDir: `${root}/radius/src/renderer/shared/inspector-stubs`,
      prependAliases: [
        // Resolve the icon module identically in Radius tests and shared UI.
        { find: '@lobehub/icons', replacement: `${root}/packages/chat-ui/node_modules/@lobehub/icons` },
        { find: '@main', replacement: `${root}/radius/src/main` },
        // The hook needs only QuestionPrompt; avoid loading unrelated optional tools.
        { find: '@inspector/chat-ui/tools', replacement: `${root}/packages/chat-ui/src/tools/QuestionPrompt.tsx` },
        { find: 'react-dom', replacement: `${root}/radius/node_modules/react-dom` },
        { find: 'react', replacement: `${root}/radius/node_modules/react` },
        // React 19 provides this hook natively; the CJS compatibility shim would
        // otherwise require Base UI's separate pnpm peer instead of this alias.
        { find: /^use-sync-external-store\/shim$/, replacement: `${root}/radius/node_modules/react` },
        // The test root is the monorepo; the production root is radius/.
        ...['prosemirror-state', 'prosemirror-model', 'prosemirror-view', 'prosemirror-transform']
          .map((find) => ({ find, replacement: `${root}/radius/node_modules/${find}` })),
      ],
    }),
    dedupe: [...RADIUS_VITE_DEDUPE],
    extensions: [...RADIUS_VITE_RESOLVE_EXTENSIONS],
  },
  test: {
    // Keep Base UI on the same React instance as the aliased Radius renderer.
    setupFiles: ['@withturnstile/select/vitest-setup', 'radius/test/chat-surface/vitest-setup.mjs'],
    server: { deps: { inline: [/@base-ui\//, /@floating-ui\//] } },
    // Every test file in the repository that imports vitest: discovered, not
    // listed, so a new file runs as soon as it exists (TESTING.md).
    include: buildInventory(root).rows.filter((row) => row.lane === 'vitest').map((row) => row.file),
  },
}
