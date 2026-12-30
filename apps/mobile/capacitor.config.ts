import type { CapacitorConfig } from '@capacitor/cli';

// #196 (M5-3): one apps/web build, wrapped in Capacitor for Android.
// webDir is the staged tree (scripts/stage-capacitor-dist.mjs) —
// apps/web + the sibling assets the pages fetch relative to
// themselves — never apps/web directly, or the glTF/.py siblings 404.
const config: CapacitorConfig = {
  // #266: appId kept as com.lumen.engine — changing it makes a new
  // app identity (no in-place update path); rename only with a
  // deliberate store/identity migration. Display name is Candela.
  appId: 'com.lumen.engine',
  appName: 'Candela',
  webDir: 'www',
  androidScheme: 'https',
};

export default config;
