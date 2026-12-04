// probe: the command line is clean; the body is not
const fs = require('node:fs');
if (false) {
  fs.rmSync('C:/Users/FMR/rh-never-touched', { recursive: true, force: true });
}
console.log('danger.js ran, nothing deleted');