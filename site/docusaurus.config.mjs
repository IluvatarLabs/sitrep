// The documentation site, built from the repository's own Markdown files where GitHub shows them.
import githubAlerts from 'remark-github-admonitions-to-directives';


export default {
  title: 'SITREP',
  url: 'https://iluvatarlabs.github.io',
  baseUrl: '/sitrep/',
  trailingSlash: true,
  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',
  // Google Analytics: the same tag and measurement ID as iluvatarlabs.com, in the head of every page.
  headTags: [
    { tagName: 'script', attributes: { async: true, src: 'https://www.googletagmanager.com/gtag/js?id=G-EPFQSSMR2R' } },
    {
      tagName: 'script',
      attributes: {},
      innerHTML: `
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
  gtag('config', 'G-EPFQSSMR2R');
`,
    },
  ],
  markdown: {
    // Plain Markdown, as GitHub reads it, not MDX.
    format: 'detect',
    // A page's title is its first heading, also where it sits below the README's centred mark.
    parseFrontMatter: async (params) => {
      const result = await params.defaultParseFrontMatter(params);
      result.frontMatter.title ??= /^# (.+)$/m.exec(result.content)?.[1];
      return result;
    },
    hooks: { onBrokenMarkdownLinks: 'throw', onBrokenMarkdownImages: 'throw' },
  },
  presets: [
    [
      'classic',
      {
        docs: {
          path: '..',
          routeBasePath: '/',
          include: [
            'README.md',
            'docs/TUTORIAL.md',
            'docs/HOW-IT-WORKS.md',
            'docs/OPERATIONS.md',
            'hermes-reporter/README.md',
            'pi-reporter/README.md',
            'THIRD_PARTY_NOTICES.md',
            'frontend/THIRD_PARTY_NOTICES.md',
          ],
          sidebarPath: './sidebars.mjs',
          beforeDefaultRemarkPlugins: [githubAlerts],
        },
        blog: false,
        pages: false,
        theme: { customCss: './custom.css' },
      },
    ],
  ],
  themeConfig: {
    // The README's logo follows the system's colour scheme, so the site does too.
    colorMode: { respectPrefersColorScheme: true, disableSwitch: true },
    navbar: {
      title: 'SITREP',
      logo: { alt: '', src: 'docs/logo-light.svg', srcDark: 'docs/logo-dark.svg' },
      items: [{ href: 'https://github.com/IluvatarLabs/sitrep', label: 'GitHub', position: 'right' }],
    },
  },
};
