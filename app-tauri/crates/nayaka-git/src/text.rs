//! Text limits counted like JavaScript strings (UTF-16 units), so both versions cut at the same place.

pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// The first `max` units, and whether something was cut off.
pub fn cut16(s: &str, max: usize) -> (&str, bool) {
    let mut n = 0;
    for (i, c) in s.char_indices() {
        n += c.len_utf16();
        if n > max {
            return (&s[..i], true);
        }
    }
    (s, false)
}

/// The last `max` units.
pub fn tail16(s: &str, max: usize) -> &str {
    let mut n = 0;
    for (i, c) in s.char_indices().rev() {
        n += c.len_utf16();
        if n > max {
            return &s[i + c.len_utf8()..];
        }
    }
    s
}
