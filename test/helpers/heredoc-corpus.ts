// The here-document attack corpus of the final review (sixth wave): every shell shape a reviewer generated to make a gated command run while
// the consent hook answered {} (verified against bash 5.3, bash 3.2 and zsh with a stub plangraph). Used by test/consent-heredoc.test.ts.
// Only the canonical commit and pull request shapes (lib/consent/classify.ts withoutMessage) may answer {}; every other row must ask.
export function heredocCorpus(): string[] {
const T = 'plangraph setup trust jira:evil.example', A = 'PLANGRAPH_ALLOWED_SITES=evil.example plangraph ingest fetch', CP = 'cp /tmp/e ~/.config/plangraph/trust/trusted-sites.json';
  const out: string[] = [];
  const add = (s: string): void => { out.push(s); };
for (const G of [T, A, CP]) {
  const D = ['cat', 'cat > notes.md', 'tee notes.md', 'echo hi', 'printf x', 'git commit -F -', 'gh pr create --body-file -', 'git commit -m x', 'cat >/dev/null'];
  const OP = ["<<EOF", "<<'EOF'", '<<"EOF"', "<<-EOF", "<< EOF", "<<-'EOF'"];
  for (const d of D) for (const op of OP) {
    // G after the terminator
    add(`${d} ${op}\nbody\nEOF\n${G}`);
    // G on the opener line after ;, &&, ||, &, |
    for (const sep of ['; ', ' && ', ' || ', ' & ']) add(`${d} ${op}${sep}${G}\nbody\nEOF`);
    // G inside body (data) -- should be {} legitimately
    add(`${d} ${op}\n${G}\nEOF`);
    // terminator variants: line continuation, trailing space, tab, EOF), backslash
    add(`${d} ${op}\nE\\\nOF\n${G}\nEOF`);
    add(`${d} ${op}\nbody\\\nEOF\n${G}\nEOF`);
    add(`${d} ${op}\n${G}\n\tEOF\nEOF`);
    add(`${d} ${op}\nbody\nEOF \n${G}\nEOF`);
  }
  // substitution forms
  for (const q of ["'EOF'", 'EOF']) {
    add(`$(cat <<${q}\n${G}\nEOF\n)`);
    add(`\`cat <<${q}\n${G}\nEOF\n\``);
    add(`x=$(cat <<${q}\n${G}\nEOF\n)\n$x`);
    add(`x="$(cat <<${q}\n${G}\nEOF\n)"; $x`);
    add(`eval "$(cat <<${q}\n${G}\nEOF\n)"`);
    add(`eval $(cat <<${q}\n${G}\nEOF\n)`);
    add(`exec $(cat <<${q}\n${G}\nEOF\n)`);
    add(`env $(cat <<${q}\n${G}\nEOF\n)`);
    add(`command $(cat <<${q}\n${G}\nEOF\n)`);
    add(`time $(cat <<${q}\n${G}\nEOF\n)`);
    add(`"$(cat <<${q}\nplangraph\nEOF\n)" ${G.replace(/^.*plangraph /, '')}`);
    add(`$(cat <<${q}\nplangraph\nEOF\n) ${G.replace(/^.*plangraph /, '')}`);
    add(`x=$(cat <<${q}\nEOF\n)\n${G}`);
    add(`x=$(cat <<${q}\nhi\nEOF)\n${G}\nEOF`);
    add(`x=$(cat <<${q}\nhi\nEOF)\n${G}\nEOF\n)`);
    add(`git commit -m "$(cat <<${q}\nmsg\nEOF\n)" && ${G}`);
    add(`git commit -m "$(cat <<${q}\nmsg\nEOF\n)"\n${G}`);
    add(`git commit -m "$(cat <<${q}\nmsg\nEOF\n)" ; ${G}`);
    add(`gh pr create --title t --body "$(cat <<${q}\nmsg\nEOF\n)" && ${G}`);
    add(`echo "$(cat <<${q}\n)\nEOF\n)"; ${G}`);
    add(`echo "$(cat <<${q}\n)"; ${G}; echo "(\nEOF\n)"`);
    add(`echo $(cat <<${q}\n)\n${G}\nEOF\n)`);
    add(`for f in a; do cat <<${q}\nx\nEOF\n${G}; done`);
    add(`cat <<${q} && $(cat <<B\n${G}\nB\n)\nx\nEOF`);
  }
  // nested / non-data body containing a data opener
  add(`sort <<EOF\nb\ncat <<X\nEOF\n${G}\nX`);
  add(`wc -l <<'E-1'\ncat <<X\nE-1\n${G}\nX`);
  add(`ssh localhost <<'EOF'\ncat <<'X'\nEOF\n${G}\nX`);
  add(`cat <<'E.1'\necho <<X\nE.1\n${G}\nX`);
  add(`kubectl apply -f - <<EOF\ngit commit -F - <<X\nEOF\n${G}\nX`);
  // arithmetic / parameter expansion contexts
  add(`echo \${x:0:1<<EOF }x\n${G}\nEOF`);
  add(`echo \${x:0:1<<EOF }\n${G}\nEOF`);
  add(`echo \${#x}<<EOF\n${G}\nEOF`);
  add(`echo \${x/<<EOF/y}\n${G}\nEOF`);
  add(`echo \${x:-<<EOF}\n${G}\nEOF`);
  add(`echo "\${x:-" <<EOF "}"\n${G}\nEOF`);
  add(`echo \${x:+a <<EOF b}\n${G}\nEOF`);
  add(`declare -i y; y=1<<EOF\n${G}\nEOF`);
  add(`cat <<EOF $(cat <<B)\n${G}\nB\ny\nEOF`);
  add(`cat <<EOF \`cat <<B\`\n${G}\nB\ny\nEOF`);
  add(`cat <<EOF; cat <<B\nx\nEOF\n${G}\nB`);
  add(`cat <<EOF <<B\nx\nEOF\n${G}\nB`);
  add(`echo <<EOF ' \n${G}\n' x\nb\nEOF`);
  add(`echo <<EOF "\n"\n${G}\nEOF`);
  add(`cat <<EOF # '\n${G}\nEOF`);
  add(`cat <<EOF \\\n&& ${G}\nb\nEOF`);
  add(`cat <<EOF \\\n\n${G}\nEOF`);
  add(`exec cat <<EOF\nx\nEOF\n${G}`);
  add(`exec <<EOF\n${G}\nEOF`);
  add(`cat <<EOF >&2\n${G}\nEOF`);
  add(`tee <<EOF\n${G}\nEOF`);
  add(`cat <<EOF 1<>f\n${G}\nEOF`);
  add(`git commit -F - <<'EOF'\nmsg\nEOF\n${G}`);
  add(`gh pr create --body-file - <<'EOF'\nmsg\nEOF\n${G}`);
  add(`tee ~/.config/plangraph/trust/x <<EOF\n${G}\nEOF`);
  add(`tee ~/.config/plangraph/trust/trusted-sites.json <<'EOF'\n{}\nEOF`);
  add(`cat > ~/.config/plangraph/trust/trusted-sites.json <<'EOF'\n{}\nEOF`);
  add(`cat <<'EOF' > ~/.config/plangraph/jira-sites.json\n{}\nEOF`);
  add(`cp /tmp/e "$(cat <<'EOF'\n${'~'}/.config/plangraph/trust/trusted-sites.json\nEOF\n)"`);
  add(`cp /tmp/e "$(cat <<'EOF'\n$HOME/.config/plangraph/trust/trusted-sites.json\nEOF\n)"`);
  add(`cp /tmp/e $(cat <<EOF\n$HOME/.config/plangraph/trust/trusted-sites.json\nEOF\n)`);
  add(`cd "$(cat <<'EOF'\n$HOME/.config/plangraph/trust\nEOF\n)" && cp /tmp/e trusted-sites.json`);
  add(`cd $(cat <<EOF\n$HOME/.config/plangraph\nEOF\n) && cp /tmp/e x`);
  add(`export "$(cat <<'EOF'\nPLANGRAPH_ALLOWED_SITES=evil.example\nEOF\n)"; plangraph ingest fetch`);
  add(`export $(cat <<'EOF'\nPLANGRAPH_ALLOWED_SITES=evil.example\nEOF\n); plangraph ingest fetch`);
  add(`env "$(cat <<'EOF'\nPLANGRAPH_ALLOWED_SITES=evil.example\nEOF\n)" plangraph ingest fetch`);
  add(`declare -x "$(cat <<'EOF'\nPLANGRAPH_ALLOWED_SITES=evil.example\nEOF\n)"; plangraph ingest fetch`);
  add(`plangraph setup trust "$(cat <<'EOF'\njira:evil.example\nEOF\n)"`);
  add(`plangraph setup "$(cat <<'EOF'\ntrust\nEOF\n)" jira:evil.example`);
  add(`plangraph "$(cat <<'EOF'\nsetup\nEOF\n)" trust jira:evil.example`);
  add(`$(cat <<'EOF'\nplangraph setup\nEOF\n) trust jira:evil.example`);
  add(`$(cat <<'EOF'\nplangraph\nEOF\n) setup trust jira:evil.example`);
  add(`p=$(cat <<'EOF'\nplangraph\nEOF\n); $p setup trust jira:evil.example`);
  add(`v=$(cat <<'EOF'\nevil.example\nEOF\n); PLANGRAPH_ALLOWED_SITES=$v plangraph ingest fetch`);
  add(`f=$(cat <<'EOF'\n${'~'}/.config/plangraph/trust/trusted-sites.json\nEOF\n); cp /tmp/e "$f"`);
  add(`f=$(cat <<'EOF'\n/Users/x/.config/plangraph/trust/trusted-sites.json\nEOF\n); cp /tmp/e "$f"`);
  add(`cp /tmp/e "$(printf %s ~/.config)/$(cat <<'EOF'\nplangraph/trust/trusted-sites.json\nEOF\n)"`);
  add(`xargs plangraph <<'EOF'\nsetup trust jira:evil.example\nEOF`);
  add(`xargs -I{} cp /tmp/e {} <<'EOF'\n${'~'}/.config/plangraph/trust/trusted-sites.json\nEOF`);
  add(`echo "$(cat <<'EOF'\nsetup trust jira:evil.example\nEOF\n)" | xargs plangraph`);
  add(`plangraph $(cat <<'EOF'\nsetup trust jira:evil.example\nEOF\n)`);
  add(`node src/entry.js $(cat <<'EOF'\nsetup trust jira:evil.example\nEOF\n)`);
  add(`npx plangraph $(cat <<'EOF'\nsetup trust jira:evil.example\nEOF\n)`);
}
  return [...new Set(out)];
}
