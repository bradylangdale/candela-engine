import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import starlightTypeDocPlugin, { typeDocSidebarGroup } from 'starlight-typedoc';

export default defineConfig({
  site: 'https://bradylangdale.github.io',
  // #266/#267: Pages base follows the repo name and stays
  // '/candela-engine' until Brady renames the repo in GitHub Settings;
  // flip it together with build-docs.py BASE in that same change.
  // Homepage links are relative, so nothing else needs the base.
  base: '/candela-engine',
  outDir: process.env.DOCS_OUT || 'dist',
  integrations: [
    starlight({
      title: 'Candela',
      description:
        'One candle. Every bounce. Cross-platform 3D engine: WebGPU primary / WebGL2 fallback, PBR with real-time global illumination, rigid-body physics, and a real Python interpreter for runtime scripting.',
      logo: {
        src: './src/assets/logo.svg',
        alt: 'Candela candle logo',
      },
      favicon: '/favicon.svg',
      // JetBrains Mono everywhere; Bebas Neue only for the giant
      // CANDELA wordmark (condensed poster caps) in HeroCornell.
      head: [
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'preconnect',
            href: 'https://fonts.gstatic.com',
            crossorigin: true,
          },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=Bebas+Neue&family=JetBrains+Mono:wght@400;600;700;800&display=swap',
          },
        },
        {
          tag: 'meta',
          attrs: { name: 'theme-color', content: '#000000' },
        },
      ],
      customCss: ['./src/styles/starlight.css'],
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/bradylangdale/candela-engine' },
      ],
      sidebar: [
        {
          label: 'Guides',
          items: [
            { label: 'Scope', link: '/scope/' },
            { label: 'Architecture', link: '/architecture/' },
            { label: 'Decisions', link: '/decisions/' },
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
