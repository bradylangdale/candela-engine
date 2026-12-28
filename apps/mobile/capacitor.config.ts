import type { CapacitorConfig } from '@capacitor/cli';

// #196 (M5-3): one apps/web build, wrapped in Capacitor for Android.
// webDir is the staged tree (scripts/stage-capacitor-dist.mjs) —
// apps/web + the sibling assets the pages fetch relative to
// themselves — never apps/web directly, or the glTF/.py siblings 404.
const config: CapacitorConfig = {
  appId: 'com.lumen.engine',
  appName: 'Lumen',
  webDir: 'www',
  androidScheme: 'https',
};

export default config;
