import picomatch from 'picomatch';

// `*` matches within a path segment, `**` across segments, `?` one character; a pattern without wildcards is an exact path.
// Dotfiles match like other names, and brackets, braces and parentheses are literal characters, as they always were in ForgeHands globs.
// Escaping them first keeps picomatch's extra syntax out; `strictSlashes` stops `*` from matching a trailing slash.
export function globToRegExp(glob: string): RegExp {
  const literal = glob.replace(/[.+^${}()|[\]\\@!]/g, '\\$&');
  return picomatch.makeRe(literal, {
    dot: true,
    nobrace: true,
    noextglob: true,
    nonegate: true,
    strictSlashes: true,
  });
}
