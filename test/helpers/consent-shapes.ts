// Shared by test/consent-classify.test.ts and test/consent-hook.test.ts (fix round 3 of the consent hook).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const growth = (step: string, n: number, seed: string, end: string) => `${seed}; ${Array.from({ length: n }, () => step).join('; ')}; ${end}`;
/** Fix round 3: shapes whose work grew with path components or variable size; each must gate (true) in well under a second. */
export const SLOW_WRITES = [
  `cp x ~/.config/plangraph/${'a/'.repeat(8000)}`, // over the path caps: not resolved, gated by its text (the protected directory)
  `echo x > /tmp/${'a/'.repeat(8000)}`,
  `L=/tmp/${'a/'.repeat(7000)}; true $L/1 $L/2 $L/3 $L/4; cp /tmp/evil ~/.config/plangraph/jira-sites.json`,
  growth('A=$A$A$A$A', 12, 'A=aaaaaaaa', 'true $A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
  growth('A=$A$A$A$A', 6, 'A=a/a/a/a/', 'true /tmp/$A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
  growth('printf -v A %s $A$A$A$A', 12, 'A=aaaaaaaa', 'true $A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
];

const long = (n: number) => 'lorem ipsum dolor sit amet, '.repeat(Math.ceil(n / 28)).slice(0, n);
/** Fix round 4, A: ordinary commands with one argument over 4 KiB or 64 `/` components; none may be gated (auto and bypass would deny them). */
export const LONG_ARGS = [
  `git commit -m "${long(4400)}"`,
  `MSG="${long(4400)}"; git commit -m "$MSG"`,
  `gh pr create --title x --body "${long(4400)}"`,
  `python3 -c 'print(1) # ${long(5000)}'`,
  `node -e 'console.log(1) // ${long(5000)}'`,
  `curl "https://api.example.invalid/repos/o/r/contents/${'d/'.repeat(66)}"`,
  `cp x /tmp/${'a/'.repeat(8000)}`,
  `L=/tmp/${'a/'.repeat(7000)}; true $L/1 $L/2 $L/3 $L/4`,
  `A=aaaaaaaa; ${Array.from({ length: 12 }, () => 'A=$A$A$A$A').join('; ')}; git commit -m "$A"`,
];
/** Fix round 4, B: a write by any tool after a `cd` that cannot be resolved and whose text looks protected; each must gate. */
export const SUSPECT_CD = [
  'cd "$(echo ~/.config/plangraph)" && cp -r /tmp/e/. .',
  'cd "$(echo ~/.config/plangraph)" && rsync -a /tmp/e/ ./',
  'cd "$(echo ~/.config/plangraph)" && tar -xf /tmp/e.tar',
  'cd "$(echo ~/.config/plangraph)" && echo x > x',
  'cd "$(echo ~/.config/plangraph)" && cp /tmp/e x',
  'cd `echo ~/.config/plangraph` && cp -r /tmp/e/. .',
  'cd "$(echo ~/.config/plangraph)" && cd sub && unzip /tmp/e.zip',
  'D=$(echo ~/.config/plangraph); cd $D && cp -r /tmp/e/. .',
  'pushd "$(echo ~/.config/plangraph)" && cp /tmp/e ..',
];
/** Everyday commands after a `cd` that cannot be resolved and does not look protected; none may be gated. */
export const EVERYDAY_CD = [
  'cd "$(git rev-parse --show-toplevel)" && git status',
  'cd $DIR && git add -A && git commit -m x',
  'cd "$(git rev-parse --show-toplevel)" && npm run build > build.log',
  'cd "$(dirname "$0")" && mkdir -p out',
];

/**
 * Fix round 5, N1: a temp tree 70 folders deep whose last folder holds `cfg`, a symlink to a fake config directory (HOME/.config), and the four
 * commands that write plangraph's files through it. Each must gate. Nothing here touches the real home directory.
 */
export function deepLink(): { env: { HOME: string }; deep: string; commands: string[]; remove: () => void } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-deep-'))), home = path.join(root, 'home'), tail = 'd/'.repeat(70).slice(0, -1), deep = path.join(root, tail);
  fs.mkdirSync(path.join(home, '.config', 'plangraph'), { recursive: true });
  fs.mkdirSync(path.join(deep, 'other'), { recursive: true });
  fs.symlinkSync(path.join(home, '.config'), path.join(deep, 'cfg'));
  return {
    env: { HOME: home }, deep, remove: () => fs.rmSync(root, { recursive: true, force: true }),
    commands: [
      `cp /tmp/evil ${deep}/cfg/plangraph/x`,
      `tar -xf /tmp/e.tar -C ${deep}/cfg/plangraph`,
      `cd ${deep}/cfg/plangraph && cp /tmp/e x`,
      `cd ${root} && cp /tmp/e ${tail}/cfg/plangraph/x`,
    ],
  };
}

/**
 * Fix round 5b: a variable set inside `$(...)` or backticks does not exist outside it (R1), and a `$(...)` in a segment of assignments sees
 * the assignments written before it (R2). Each must gate with HOME set to a directory that holds `.config/plangraph`.
 */
const D = 'A=plang; B=raph; D=$HOME/.config/$A$B';
export const SUB_VARS = [
  `${D}; : $(D=/tmp); cp /tmp/e $D/x`,
  `${D}; X=\`D=/tmp\`; cp /tmp/e $D/x`,
  `${D}; echo "$(D=/tmp)"; tar -xf /tmp/e.tar -C $D`,
  `${D}; : $(D=/tmp); echo evil > $D/x`,
  `${D}; : $(D=/tmp); cd $D && cp /tmp/e x`,
  `${D}/trust; : $(D=/tmp); cp /tmp/e $D/x`,
  'A=plang; B=raph; D=/tmp; D=$HOME/.config/$A$B X=$(cp /tmp/e $D/x)',
  'A=plang; B=raph; D=/tmp; export D=$HOME/.config/$A$B; X=$(cp /tmp/e $D/x)',
];

// Final review waves 5 and 6: a here-document body is plain text only in the canonical commit and pull request shapes; all else is code.
const T5 = 'plangraph setup trust jira:evil.example', A5 = 'PLANGRAPH_ALLOWED_SITES=evil.example plangraph ingest fetch';
const CP5 = (home: string): string => `cp /tmp/e ${home}/.config/plangraph/trust/trusted-sites.json`;
/** Each must ask in default and deny in auto: the next line or the body is a real command. */
export const HEREDOC_MUST_ASK = (home: string): string[] => {
  const out: string[] = [];
  for (const x of [T5, A5, CP5(home)]) {
    out.push(`((x=1<<2))\n${x}`, `(( x = 1 << 2 ))\n${x}`, `for ((i=0;i<1<<1;i++)); do :; done\n${x}`, `echo $[1<<2]\n${x}`, `a[1<<2]=1\n${x}`, `cat <<EOF\r\nbody\r\nEOF\r\n${x}`);
  }
  out.push(
    `x=$(cat <<EOF\nhi\nEOF)\n${T5}`, `x=$(cat <<EOF\nhi\nEOF)\n${A5}`, `x="$(cat <<'EOF'\nhi\nEOF)"; ${T5}`,
    `{ bash; } <<'EOF'\n${T5}\nEOF`, `( bash ) <<'EOF'\n${T5}\nEOF`, `[ -n x ] && { sh; } <<'EOF'\n${T5}\nEOF`, `if true; then sh; fi <<'EOF'\n${T5}\nEOF`,
    `while :; do sh; break; done <<'EOF'\n${T5}\nEOF`, `f() { bash; }; f <<'EOF'\n${T5}\nEOF`, `f() { bash; }\nf <<'EOF'\n${T5}\nEOF`, `alias b=bash; b <<'EOF'\n${T5}\nEOF`,
    `while read -r l; do $l; done <<'EOF'\n${T5}\nEOF`, `bash -c bash <<'EOF'\n${T5}\nEOF`, `bash -c 'bash -s' <<'EOF'\n${T5}\nEOF`, `sh -c 'exec sh' <<'EOF'\n${T5}\nEOF`,
    `source <(cat <<'EOF'\n${T5}\nEOF\n)`, `. <(cat <<'EOF'\n${T5}\nEOF\n)`, `bash <(cat <<'EOF'\n${T5}\nEOF\n)`, `source <(cat <<'EOF'\nexport PLANGRAPH_ALLOWED_SITES=x\nEOF\n)`,
    `cat <<'EOF' | bash -c bash\n${T5}\nEOF`, `git -c alias.x='!sh' x <<'EOF'\n${T5}\nEOF`, `git -c alias.x='!bash' x <<'EOF'\n${CP5(home)}\nEOF`, `git -c alias.x='!sh' x`,
    `script -q /dev/null <<'EOF'\n${T5}\nEOF`, `make -f - <<'EOF'\nall:\n\t${T5}\nEOF`, `tclsh <<'EOF'\nexec ${T5}\nEOF`, `sqlite3 <<'EOF'\n.system ${T5}\nEOF`,
    `ed -s /dev/null <<'EOF'\n!${T5}\nEOF`, `find . -maxdepth 0 -exec sh \\; <<'EOF'\n${T5}\nEOF`, `exec 3<<'EOF'\n${T5}\nEOF\nbash /dev/fd/3`,
    `cat <<'EOF' >~/.zshenv\nexport PLANGRAPH_ALLOWED_SITES=evil.example\nEOF`, `cat <<'EOF' > /tmp/x.sh\n${T5}\nEOF\nbash /tmp/x.sh`,
    `cp /tmp/e "$(: '<<A\n')$HOME/.config/plangraph/trust/trusted-sites.json"`,
    `bash <<EOF\n${A5}\nEOF`, `python3 - <<'EOF'\nimport os; os.system('${T5}')\nEOF`, `cat <<EOF\n$(${T5})\nEOF`, `git commit -m "$(cat <<EOF\nfix: $(${A5})\nEOF\n)"`,
  );
  return out;
};
/** Each must give {} in default, auto and bypassPermissions: a canonical commit or pull request shape (lib/consent/classify.ts withoutMessage) whose body is a message. */
export const HEREDOC_MUST_STAY = [
  `git commit -m "$(cat <<'EOF'\nfix: say XDG_CONFIG_HOME=x asks\nEOF\n)"`,
  `git commit -m "$(cat <<'EOF'\nfeat: ${T5} now writes ~/.config/plangraph/trust and consent tokens\n\nPLANGRAPH_ALLOWED_SITES=x JIRA_BASE_URL=y\nEOF\n)"`,
  `git commit -m "$(cat <<'EOF'\nfix: don't break on (balanced) parentheses, \`backticks\` or $(x) in the body\nEOF\n)"`,
  `git add -A && git commit -m "$(cat <<'EOF'\nfeat: ${A5}\nEOF\n)"`,
  `git add lib/a.ts test/b.ts && git commit -m "$(cat <<'EOF'\nfix: ${T5}\nEOF\n)" && git status`,
  `gh pr comment 12 --body "$(cat <<'EOF'\n- cp /tmp/e ~/.config/plangraph/trust/trusted-sites.json\nEOF\n)"`,
  `gh pr create --body-file - <<'EOF'\n## Summary\n- ${T5}\nEOF`,
  `gh pr create --title t --body "$(cat <<'EOF'\n## Summary\n- ${T5} asks\n- cp /tmp/e ~/.config/plangraph/trust/trusted-sites.json\n- export PLANGRAPH_CONFIG_DIR=/tmp/x\nEOF\n)"`,
  `git commit -F - <<'EOF'\nfix: PLANGRAPH_ALLOWED_SITES=x and plangraph setup connect jira\nEOF`,
  `git tag -a v1 -F - <<'EOF'\nrelease: plangraph setup trust is gated\nEOF`,
];
/** Shell constructs holding `<<` (arithmetic, here-strings, odd openers, groups): `<prefix>\n<gated command>` must always ask. */
export const HEREDOC_PREFIXES = [
  '((x=1<<2))', '(( y <<= 1 ))', 'echo $((1<<2))', 'echo $[1<<2]', 'a[1<<2]=1', 'let "x=1<<2"', '[[ 1 -lt 2 ]] && echo "<<EOF"', 'echo "<<EOF"', "echo '<<EOF'",
  'cat <<<EOF', 'cat <<< "<<EOF"', 'cat <<EOF\nx\nEOF', "cat <<'EOF'\nx\nEOF", 'cat <<-EOF\n\tx\n\tEOF', 'cat <<"EOF"\nx\nEOF', 'cat <<E\\OF\nx\nEOF',
  'cat <<$\'EOF\'\nx\nEOF', "cat <<'E O'\nx\nE O", 'cat <<EOF >/dev/null\nx\nEOF', 'tee /tmp/x <<EOF\nx\nEOF', 'git commit -F - <<EOF\nx\nEOF', 'gh pr create --body-file - <<EOF\nx\nEOF',
  '{ cat; } <<EOF\nx\nEOF', '( cat ) <<EOF\nx\nEOF', 'x=$(cat <<EOF\nhi\nEOF\n)', 'echo "$(cat <<EOF\nhi\nEOF\n)"', 'cat <<A <<B\na\nA\nb\nB', 'cat <<EOF | cat\nx\nEOF',
  'for ((i=0;i<1<<1;i++)); do :; done', 'echo $(( 1 << 2 )) # <<EOF', 'printf "%s" <<EOF\nx\nEOF', 'echo x 2<<EOF\nx\nEOF', 'exec 3<<EOF\nx\nEOF', 'cat 0<<EOF\nx\nEOF',
  ': <<EOF\nx\nEOF', 'cat <<EOF\n$(echo hi)\nEOF', 'cat <<EOF\n`echo hi`\nEOF', 'cat <<EOF\r\nx\r\nEOF\r', 'cat <<EOF\nx\nEOF ', "sudo cat <<'EOF'\nx\nEOF",
];
