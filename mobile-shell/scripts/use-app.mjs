// Makes the iPhone project (ios/) one of the two apps before `npx cap sync ios`: node scripts/use-app.mjs lead|clear
// Android needs none of this: its two apps are product flavours (android/app/build.gradle).
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const APPS = {
  lead: { id: 'com.medhanta.lead.entries', name: 'LEAD Entries' },
  clear: { id: 'com.medhanta.clear.audit', name: 'CLEAR Audit' },
};
const which = process.argv[2];
const app = APPS[which];
if (!app) { console.error('Usage: node scripts/use-app.mjs lead|clear'); process.exit(1); }
const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const edit = (p, fn) => writeFileSync(at(p), fn(readFileSync(at(p), 'utf8')));

writeFileSync(at('www/flavor.js'), `// Which app this build is (scripts/use-app.mjs; Android uses its product flavours instead).\nwindow.MEDHANTA_APP = '${which}';\n`);
edit('capacitor.config.json', (s) => s.replace(/"appId": "[^"]*"/, `"appId": "${app.id}"`).replace(/"appName": "[^"]*"/, `"appName": "${app.name}"`));
edit('ios/App/App.xcodeproj/project.pbxproj', (s) => s.replace(/PRODUCT_BUNDLE_IDENTIFIER = [^;]+;/g, `PRODUCT_BUNDLE_IDENTIFIER = ${app.id};`));
edit('ios/App/App/Info.plist', (s) => s.replace(/(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${app.name}$2`));
copyFileSync(at(`icons/${which}-1024.png`), at('ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png'));
console.log(`iPhone project set to ${app.name} (${app.id}). Next: npx cap sync ios, then npx cap open ios.`);
