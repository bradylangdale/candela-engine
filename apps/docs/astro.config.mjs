import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import starlightTypeDocPlugin, { typeDocSidebarGroup } from 'starlight-typedoc';

export default defineConfig({
  site: 'https://bradylangdale.github.io',
  // #266: Pages base follows the repo name. Flip to '/candela-engine'
  // in the same change that lands after Brady renames the repo
  // lumen-engine -> candela-engine in GitHub Settings (and update
  // the github.io/lumen-engine links + build-docs.py site URL).
  base: '/lumen-engine',
  outDir: process.env.DOCS_OUT || 'dist',
  integrations: [
    starlight({
      title: 'Candela Engine',
      description:
        'Cross-platform 3D engine: WebGPU primary / WebGL2 fallback, PBR with tiered global illumination, rigid-body physics, and a real Python interpreter for runtime scripting.',
      customCss: ['./src/styles/starlight.css'],
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/bradylangdale/lumen-engine' },
      ],
      sidebar: [
        {
          label: 'Guides',
          items: [
            { label: 'Scope', link: '/scope/' },
            { label: 'Architecture', link: '/architecture/' },
            { label: 'Decisions', link: '/decisions/' },
            { label: 'Roadmap', link: '/roadmap/' },
            { label: 'Project management', link: '/project-management/' },
            { label: 'GitHub setup', link: '/github-setup/' },
            { label: 'CI/CD & Pages', link: '/ci-cd/' },
            { label: 'Two-agent workflow', link: '/agents/' },
            { label: 'M0 prior art', link: '/m0-prior-art/' },
            { label: 'M1 core scope', link: '/m1-core-scope/' },
            { label: 'Planning', link: '/planning/' },
            { label: 'Coding standards', link: '/coding-standards/' },
            { label: 'M1 performance', link: '/m1-perf/' },
            { label: 'Demos', link: '/demos/' },
          ],
        },
        typeDocSidebarGroup,
      ],
      plugins: [
        starlightTypeDocPlugin({
          entryPoints: [
            '../../packages/engine/src/index.ts',
            '../../packages/physics/src/index.ts',
            '../../packages/python-bridge/src/index.ts',
          ],
          tsconfig: '../../packages/engine/tsconfig.json',
          output: 'reference',
          sidebar: { label: 'API reference' },
        }),
      ],
    }),
  ],
});
