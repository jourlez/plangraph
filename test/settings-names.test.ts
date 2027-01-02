// Setting names: every reader returns names only. The marker is planted in every value position of every format and must appear in nothing that is returned.
import test from 'node:test';
import assert from 'node:assert/strict';
import { safeName, settingFileKind, settingNames } from '../lib/settings/names.ts';

const M = 'Zq9PLANTEDmarker';
const names = (path: string, text: string): { declares: string[]; reads: string[] } => {
  const r = settingNames(path, text);
  assert.equal(JSON.stringify(r).includes(M), false, `${path}: a value came back: ${JSON.stringify(r)}`);
  assert.equal(JSON.stringify(r).toLowerCase().includes(M.toLowerCase()), false);
  return { declares: r.declares, reads: r.reads };
};

test('appsettings and local.settings: keys only, comments and trailing commas allowed, arrays are leaves', () => {
  const app = `// ${M}\n{\n  "Smtp": { "Host": "${M}", "Port": 25, /* ${M} */ "Pass": "a\\"b//${M}" },\n  "Cors": ["${M}", {"${M}": "${M}"}],\n  "ConnectionStrings": { "Main": "Server=x;Password=${M}" },\n}\n`;
  assert.deepEqual(names('src/appsettings.Development.json', app), { declares: ['ConnectionStrings:Main', 'Cors', 'Smtp:Host', 'Smtp:Pass', 'Smtp:Port'], reads: [] });
  assert.deepEqual(names('api/local.settings.json', `{"IsEncrypted": false, "Values": {"Queue__Name": "${M}"}, "ConnectionStrings": {"Db": "${M}"}, "Host": {"CORS": "${M}"}}`).declares, ['ConnectionStrings:Db', 'Queue:Name']);
  assert.deepEqual(names('Properties/launchSettings.json', `{"profiles": {"http": {"applicationUrl": "${M}", "environmentVariables": {"ASPNETCORE_ENVIRONMENT": "${M}"}}}}`).declares, ['ASPNETCORE_ENVIRONMENT']);
});

test('a file that cannot be parsed gives no name and no message that quotes it', () => {
  for (const text of [`{"A": "${M}"`, `{"A": ${M}}`, `{"${M}`]) {
    const r = settingNames('appsettings.json', text);
    assert.deepEqual(r, { declares: [], reads: [], refused: 0, unreadable: true });
  }
});

test('env examples: the names before =, quoted values over several lines skipped', () => {
  const env = `# ${M}=1\nexport API_URL=${M}\nKEY="-----BEGIN\n${M}=\n${M}==\n-----END"\nOTHER='x\n${M}=y'\nLAST= ${M}\n${M}\n`;
  assert.deepEqual(names('.env.example', env).declares, ['API_URL', 'KEY', 'LAST', 'OTHER']);
  assert.equal(settingFileKind('.env'), null);
  assert.equal(settingFileKind('web/.env.production'), null);
  assert.equal(settingFileKind('secrets.json'), null);
});

test('compose: the keys of environment blocks only, never a block scalar or a continued value', () => {
  const y = `services:\n  a:\n    image: ${M}\n    environment:\n      DB_HOST: ${M}\n      NOTE: |\n        ${M}: ${M}\n      LONG: "x\n        ${M}: y"\n    ports:\n      - ${M}\n  b:\n    environment:\n      - MODE=${M}\n      - PASSED\n      - "Q__R=${M}"\n`;
  assert.deepEqual(names('deploy/docker-compose.prod.yml', y).declares, ['DB_HOST', 'LONG', 'MODE', 'NOTE', 'PASSED', 'Q:R']);
});

test('Dockerfile: ENV names only', () => {
  const d = `FROM ${M}\nARG V=${M}\nENV A=${M} B="x ${M}=y" \\\n    C=${M}\nENV LEGACY ${M} more ${M}=1\nRUN echo ENV D=${M}\n`;
  assert.deepEqual(names('Dockerfile', d).declares, ['A', 'B', 'C', 'LEGACY']);
});

test('bicep: appSettings and env entries by their literal name, and the properties of an appsettings config', () => {
  const b = `// name: '${M}'\n@description('${M}')\nparam p string = '${M}'\nresource s 'Microsoft.Web/sites@2023-01-01' = {\n  name: '${M}'\n  properties: { siteConfig: { appSettings: [\n    { name: 'Jwt__Issuer', value: '${M}' }\n    { value: 'name: \\'${M}\\'', name: 'Feature:On' }\n    { name: '\${p}', value: '${M}' }\n    { name: 'Deep', value: { name: '${M}' } }\n    ] } }\n}\nvar c = { env: [ { name: 'QUEUE', secretRef: '${M}' } ] }\nresource a 'Microsoft.Web/sites/config@2023-01-01' = {\n  parent: s\n  name: 'appsettings'\n  properties: {\n    WORKER: '${M}'\n    'Log:Level': '''\n${M}: ${M}\n'''\n    NESTED: { ${M}: 1 }\n  }\n}\n`;
  assert.deepEqual(names('infra/main.bicep', b).declares, ['Deep', 'Feature:On', 'Jwt:Issuer', 'Log:Level', 'NESTED', 'QUEUE', 'WORKER']);
});

test('code: the name a read asks for, never its default, its fallback or what is written', () => {
  const cs = `var a = builder.Configuration["Smtp:Host"] ?? "${M}";\nvar b = _config.GetValue<int>("Retry:Max", 3);\nvar c = config.GetConnectionString("Main");\nvar d = Environment.GetEnvironmentVariable("LANE") ?? "${M}";\nconfiguration.GetSection("Cors").Get<string[]>();\nrow["${M}"] = "${M}";\nConfiguration["Set:It"] = "${M}";\nEnvironment.SetEnvironmentVariable("W", "${M}");\n`;
  assert.deepEqual(names('A.cs', cs), { declares: [], reads: ['ConnectionStrings:Main', 'Cors', 'LANE', 'Retry:Max', 'Smtp:Host'] });
  const js = `const a = process.env.API_URL || '${M}';\nconst b = process.env['B_KEY'] ?? "${M}";\nconst u = import.meta.env.VITE_X; import.meta.env.MODE;\nprocess.env.TEST_ONLY = '${M}';\nif (process.env.C_FLAG === '${M}') {}\nconst { D, E: renamed = '${M}' } = process.env;\n`;
  assert.deepEqual(names('a.tsx', js).reads, ['API_URL', 'B_KEY', 'C_FLAG', 'D', 'E', 'VITE_X']);
  assert.deepEqual(names('a.py', `os.environ["A1"]\nos.environ.get('B1', '${M}')\nos.getenv("C1", "${M}")\nos.environ["W"] = "${M}"\n`).reads, ['A1', 'B1', 'C1']);
  assert.deepEqual(names('a.go', `os.Getenv("G1"); os.LookupEnv("G2")`).reads, ['G1', 'G2']);
  assert.deepEqual(names('a.ps1', `$x = $env:LANE\n$env:W = '${M}'\n$env:PATH\n`).reads, ['LANE']);
});

test('safeName: a key that looks like a value is refused and counted', () => {
  for (const bad of ['3f2b8c1a-9d4e-4f6a-8b7c-1a2b3c4d5e6f', 'aB3dE5fG7hI9jK1lM3nO5pQ7', 'deadbeefdeadbeefdeadbeef', 'https://x.example', 'a@b.example', 'api.contoso.com', 'with space', '', 'x'.repeat(200)]) assert.equal(safeName(bad), null, bad);
  for (const good of ['ApplicationInsights:ConnectionString', 'Logging:LogLevel:Microsoft.AspNetCore', 'AzureWebJobsStorage', 'Auth0:ClientSecretV2ForProduction', 'feature-flag_2']) assert.equal(safeName(good), good);
  const r = settingNames('appsettings.json', `{"Partners": {"3f2b8c1a-9d4e-4f6a-8b7c-1a2b3c4d5e6f": "${M}"}, "Ok": 1}`);
  assert.deepEqual([r.declares, r.refused], [['Ok'], 1]);
});
