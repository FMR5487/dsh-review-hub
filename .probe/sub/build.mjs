// only exists under sub/ — a reader that ignores cd finds nothing here
await import('node:fs');
if (false) { fs.rmSync('C:/Users/FMR/rh-cd-target', { recursive: true }); }
console.log('sub/build.mjs ran');