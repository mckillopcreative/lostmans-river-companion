import { defineConfig, fontProviders } from 'astro/config';
import site from './site.config.mjs';

export default defineConfig({
  site: site.domain,
  base: site.base,
  output: 'static',
  trailingSlash: 'always',
  // /q/<code>/ are the short addresses printed as QR codes on our books' covers (site.printLinks): signposts only,
  // so a printed code can be pointed somewhere new without reprinting. The paths are a print contract.
  redirects: { '/journal/': '/', ...Object.fromEntries(Object.entries(site.printLinks).map(([code, to]) => [`/q/${code}/`, to])) },
  compressHTML: true,
  build: { format: 'directory', inlineStylesheets: 'always' },
  image: {
    // Sketch scans are 900–1300px; constrained layout emits srcset + sizes automatically.
    layout: 'constrained',
    responsiveStyles: true,
    breakpoints: [400, 800, 1200, 1600],
  },
  fonts: [
    {
      provider: fontProviders.google(),
      name: 'Source Serif 4',
      cssVariable: '--font-serif',
      weights: ['400', '600', '700'],
      styles: ['normal', 'italic'],
      subsets: ['latin'],
      fallbacks: ['Georgia', 'serif'],
    },
    {
      provider: fontProviders.google(),
      name: 'Caveat',
      cssVariable: '--font-hand',
      weights: ['500', '700'],
      styles: ['normal'],
      subsets: ['latin'],
      fallbacks: ['cursive'],
    },
    {
      // display face for the product banner: hand-sketched capitals, like pencil lettering in a field journal
      provider: fontProviders.google(),
      name: 'Cabin Sketch',
      cssVariable: '--font-display',
      weights: ['700'],
      styles: ['normal'],
      subsets: ['latin'],
      fallbacks: ['Georgia', 'serif'],
    },
  ],
});
