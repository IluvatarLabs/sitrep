// The documentation site, built from the repository's own Markdown files where GitHub shows them.
import githubAlerts from 'remark-github-admonitions-to-directives';

const SITE_URL = 'https://iluvatarlabs.com';
const SITE_TAGLINE = 'See, answer and trace your coding agents and your own LLM apps, on every machine, in one live view.';

const PAGE_DESCRIPTIONS = {
  '/docs/HOW-IT-WORKS.md':
    'How SITREP works: the server, reporters, session states, answering, usage and cost, and what is stored.',
  '/hermes-reporter/README.md':
    'Puts the sessions of one Hermes Agent home on the SITREP dashboard, observe-only, reading state.db read-only without hooks or plugins.',
  '/pi-reporter/README.md':
    'Puts every Pi session on the SITREP dashboard, observe-only, running as a Pi extension inside each pi process.',
  '/frontend/THIRD_PARTY_NOTICES.md':
    'Third-party SVG logo notices for the SITREP dashboard.',
};

const SITE_STRUCTURED_DATA = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': `${SITE_URL}/#organization`,
      name: 'Iluvatar Labs',
      url: `${SITE_URL}/`,
      sameAs: ['https://github.com/IluvatarLabs'],
    },
    {
      '@type': ['SoftwareApplication', 'SoftwareSourceCode'],
      '@id': `${SITE_URL}/sitrep/#software`,
      name: 'SITREP',
      description: SITE_TAGLINE,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'macOS, Linux',
      url: `${SITE_URL}/sitrep/`,
      codeRepository: 'https://github.com/IluvatarLabs/sitrep',
      sameAs: ['https://github.com/IluvatarLabs/sitrep'],
      license: 'https://github.com/IluvatarLabs/sitrep/blob/main/LICENSE',
      author: { '@id': `${SITE_URL}/#organization` },
      publisher: { '@id': `${SITE_URL}/#organization` },
    },
  ],
};

export default {
  title: 'SITREP',
  tagline: SITE_TAGLINE,
  url: SITE_URL,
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
    {
      tagName: 'script',
      attributes: { type: 'application/ld+json' },
      innerHTML: JSON.stringify(SITE_STRUCTURED_DATA),
    },
  ],
  markdown: {
    // Plain Markdown, as GitHub reads it, not MDX.
    format: 'detect',
    // A page's title is its first heading, also where it sits below the README's centred mark.
    parseFrontMatter: async (params) => {
      const result = await params.defaultParseFrontMatter(params);
      result.frontMatter.title ??= /^# (.+)$/m.exec(result.content)?.[1];
      if (!result.frontMatter.description) {
        const normalizedPath = params.filePath.replaceAll('\\', '/');
        for (const [suffix, description] of Object.entries(PAGE_DESCRIPTIONS)) {
          if (normalizedPath.endsWith(suffix)) {
            result.frontMatter.description = description;
            break;
          }
        }
      }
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
    image: 'docs/social-card.png',
    metadata: [
      { property: 'og:type', content: 'website' },
      { property: 'og:site_name', content: 'SITREP' },
      {
        property: 'og:image:alt',
        content: 'SITREP agent dashboard showing live coding agent sessions, spend, and activity',
      },
    ],
    // The README's logo follows the system's colour scheme, so the site does too.
    colorMode: { respectPrefersColorScheme: true, disableSwitch: true },
    navbar: {
      title: 'SITREP',
      logo: { alt: '', src: 'docs/logo-light.svg', srcDark: 'docs/logo-dark.svg' },
      items: [{ href: 'https://github.com/IluvatarLabs/sitrep', label: 'GitHub', position: 'right' }],
    },
  },
};
