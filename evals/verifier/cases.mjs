// Column 2 is the only column sent into the guest. All expected values, names
// and comparisons live on the host. The guest has no API for submitting a score.
export const probe = `
const { Command, Option, Help } = require('./index.js');
function parse(option, args) {
  return new Command('probe').exitOverride().configureOutput({ writeErr() {} })
    .addOption(option).parse(args, { from: 'user' });
}
const opts = (option, args) => parse(option, args).opts();
const desc = option => new Help().optionDescription(option);
function errorCode(option, args) {
  try { parse(option, args); } catch (error) { return error.code; }
  return null;
}
`;

// Ported to observable values from tj/commander.js v14.0.2 tests, MIT license
// in ../tasks/commander/LICENSE. No Jest, process spawning, or host imports.
export const regression = [
  // tests/options.variadic.test.js
  ['missing', "errorCode(new Option('-r,--required <value...>'), ['--required'])", 'commander.optionMissingArgument'],
  ['one', "opts(new Option('-r,--required <value...>'), ['--required', 'one']).required", ['one']],
  ['several', "opts(new Option('-r,--required <value...>'), ['--required', 'one', 'two']).required", ['one','two']],
  ['repeated', "opts(new Option('-r,--required <value...>'), ['--required', 'one', '--required', 'two']).required", ['one','two']],
  ['choices', "opts(new Option('-r,--required <value...>').choices(['one','two']), ['--required','one','two']).required", ['one','two']],
  ['coerce', "opts(new Option('-r,--required <value...>').argParser(parseFloat), ['--required', '1e2', '1e3']).required", 1000],
  ['optional-omitted', "opts(new Option('-o,--optional [value...]'), [])", {}],
  ['optional-flag', "opts(new Option('-o,--optional [value...]'), ['--optional']).optional", true],
  ['optional-values', "opts(new Option('-o,--optional [value...]'), ['--optional','one','two']).optional", ['one','two']],
  ['comma', "new Option('-c,--comma [value,...]').variadic", false],
  ['array-default', "opts(new Option('-c,--comma [value...]').default(['default']), ['--comma', 'CCC']).comma", ['CCC']],
  // tests/options.preset.test.js
  ['boolean', "opts(new Option('-d, --debug').preset('foo'), ['-d']).debug", 'foo'],
  ['number', "opts(new Option('-d, --debug').preset(80), ['-d']).debug", 80],
  ['optional-string', "opts(new Option('-p, --port [port]').preset('foo'), ['-p']).port", 'foo'],
  ['optional-number', "opts(new Option('-p, --port [port]').preset(80), ['-p']).port", 80],
  ['explicit', "opts(new Option('-p, --port [port]').preset('foo'), ['-p','1234']).port", '1234'],
  ['preset-parser', "opts(new Option('-p, --port [port]').preset('4').argParser(parseFloat), ['-p']).port", 4],
  ['preset-variadic', "opts(new Option('-n, --name [name...]').preset('two'), ['-n','one','-n','-n','three']).name", ['one','two','three']],
  ['negated', "opts(new Option('--no-colour').preset('foo'), ['--no-colour']).colour", 'foo'],
  // tests/help.optionDescription.test.js
  ['empty', "desc(new Option('-a'))", ''],
  ['description', "desc(new Option('-a','description'))", 'description'],
  ['boolean-default', "desc(new Option('-a','description').default(true))", 'description (default: true)'],
  ['boolean-string', "desc(new Option('-a','description').default('foo'))", 'description'],
  ['preset-help', "desc(new Option('--aa [value]', 'description').preset('abc'))", 'description (preset: "abc")'],
  ['no-boolean-preset', "desc(new Option('--bb', 'description').preset('abc'))", 'description'],
  ['env', "desc(new Option('-a', 'description').env('ENV'))", 'description (env: ENV)'],
  ['default-help', "desc(new Option('-a <value>', 'description').default('default value','custom'))", 'description (default: custom)'],
  ['default-only', "desc(new Option('-a <value>').default('default value','custom'))", '(default: custom)'],
  ['choices-help', "desc(new Option('-a <value>', 'description').choices(['one','two']))", 'description (choices: "one", "two")'],
];

const unique = [
  ['public', "opts(new Option('--tag <s...>').uniqueValues(), ['--tag','A','a','A']).tag", ['A','a']],
  ['exact', "opts(new Option('--labels <text...>').uniqueValues(), ['--labels','','X','x',' X','X ','X','','x']).labels", ['','X','x',' X','X ']],
  ['ordered', "opts(new Option('-m,--mark <k...>').uniqueValues(), ['-m','2','1','--mark','2','01','1','-m','__proto__','__proto__']).mark", ['2','1','01','__proto__']],
  ['default-absent', "opts(new Option('--include <file...>').uniqueValues().default(['x','x']), []).include", ['x','x']],
  ['default-overridden', `(() => {
     const seed = ['prefill','z'];
     const result = opts(new Option('-t,--team <n...>').default(seed).uniqueValues(), ['-t','z','a','z']);
     return [seed, result.team];
   })()`, [['prefill','z'],['z','a']]],
  ['choices', "opts(new Option('-k,--kind [v...]').choices(['a','b','A']).uniqueValues(), ['-k','b','A','b','--kind','a','A']).kind", ['b','A','a']],
  ['choices-reject', "errorCode(new Option('--lang <v...>').uniqueValues().choices(['en','fr']), ['--lang','fr','fr','FR'])", 'commander.invalidArgument'],
  ['disabled', "opts(new Option('--mode <k...>').uniqueValues().uniqueValues(false), ['--mode','y','y']).mode", ['y','y']],
  ['unchanged', "opts(new Option('--mode <k...>'), ['--mode','y','y']).mode", ['y','y']],
  ['optional', "opts(new Option('--bucket [k...]').uniqueValues(), ['--bucket']).bucket", true],
  ['custom-parser', "opts(new Option('--list <k...>').uniqueValues().argParser((v,prev='') => prev + v), ['--list','x','x']).list", 'xx'],
];

const captions = [
  ['public', "opts(new Option('--port [n]').preset('8080', '系统端口').argParser(Number), ['--port']).port", 8080],
  ['label', "desc(new Option('--port [n]').preset('8080', '系统端口'))", '(preset: 系统端口)'],
  ['command-help', "new Command('deploy').helpOption(false).addOption(new Option('--route [n]', 'target').preset('private-value', 'Local route')).helpInformation().trim().split(/\\s+/).join(' ')", 'Usage: deploy [options] Options: --route [n] target (preset: Local route)'],
  ['combined', "desc(new Option('--mode [n]', 'Mode').default('off').choices(['on','off']).preset('on', 'auto').env('MODE'))", 'Mode (choices: "on", "off", default: "off", preset: auto, env: MODE)'],
  ['hide-alone', "desc(new Option('--q [n]').preset('quiet', ''))", ''],
  ['hide-among', "desc(new Option('--i [n]', 'Input').default('in').preset('silent', '').env('FILE'))", 'Input (default: "in", env: FILE)'],
  ['reset', "desc(new Option('--fmt [n]').preset('a','smart').preset('b'))", '(preset: "b")'],
  ['replace', "desc(new Option('--fmt [n]').preset('a','smart').preset('b','new label'))", '(preset: new label)'],
  ['boolean', "desc(new Option('--pretty', 'Format').preset('raw','do not render'))", 'Format'],
  ['negated', "desc(new Option('--no-colour').preset('abc','no colour'))", ''],
  ['false-values', "[false, 0, ''].map(value => opts(new Option('--mode [k]').preset(value,'auto'), ['--mode']).mode)", [false,0,'']],
  ['explicit', "opts(new Option('--mode [k]').preset('yes','auto'), ['--mode','no']).mode", 'no'],
  ['omit', "opts(new Option('--mode [k]').default('old').preset('yes','auto'), []).mode", 'old'],
  ['source', "parse(new Option('--mode [k]').preset('yes','auto'), ['--mode']).getOptionValueSource('mode')", 'cli'],
  ['variadic', "opts(new Option('-n, --name [name...]').preset('two','fill'), ['-n','one','-n','-n','three']).name", ['one','two','three']],
];
export const targets = { 'cmd-01': unique, 'cmd-02': captions };
