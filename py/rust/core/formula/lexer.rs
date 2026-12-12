use std::borrow::Cow;

use super::types::FormulaError;

#[derive(Clone, Debug, PartialEq)]
pub enum Token<'a> {
    Num(f64),
    Str(String),
    Bool(bool),
    Err(FormulaError),
    Ident(Cow<'a, str>),
    BracketSpec(&'a str),
    SheetPrefix {
        s0: Cow<'a, str>,
        s1: Option<Cow<'a, str>>,
    },
    Op(OpTok),
    LParen,
    RParen,
    LBrace,
    RBrace,
    Comma,
    Semi,
    Colon,
    TrimColon(u8),
    Hash,
    At,
    Space,
    Eof,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpTok {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Concat,
    Add,
    Sub,
    Mul,
    Div,
    Pow,
    Percent,
}

fn split_sheet_3d(raw: String) -> (Cow<'static, str>, Option<Cow<'static, str>>) {
    if let Some(colon) = raw.find(':')
        && colon > 0
        && colon + 1 < raw.len()
    {
        return (
            Cow::Owned(raw[..colon].to_owned()),
            Some(Cow::Owned(raw[colon + 1..].to_owned())),
        );
    }
    (Cow::Owned(raw), None)
}

pub fn tokenize_formula(src: &str) -> Result<Vec<Token<'_>>, String> {
    if src.len() > 32_768 {
        return Err("Formula exceeds maximum length".to_owned());
    }
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len && bytes[i] <= 32 {
        i += 1;
    }
    if i < len && bytes[i] == b'=' {
        i += 1;
    }

    let mut tokens: Vec<Token> = Vec::with_capacity(16);

    while i < len {
        let c = bytes[i];
        if c <= 32 {
            while i < len && bytes[i] <= 32 {
                i += 1;
            }
            if i < len
                && let Some(prev) = tokens.last()
                && matches!(
                    prev,
                    Token::Ident(_) | Token::BracketSpec(_) | Token::RParen | Token::Hash
                )
            {
                tokens.push(Token::Space);
            }
            continue;
        }

        // String literal "..."
        if c == b'"' {
            i += 1;
            let mut out = String::new();
            let mut closed = false;
            while i < len {
                if bytes[i] == b'"' {
                    if i + 1 < len && bytes[i + 1] == b'"' {
                        out.push('"');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                let ch = src[i..].chars().next().ok_or("Invalid UTF-8")?;
                out.push(ch);
                i += ch.len_utf8();
            }
            if !closed {
                return Err("Unterminated string literal".to_owned());
            }
            tokens.push(Token::Str(out));
            continue;
        }

        // Quoted sheet name '...'! or 'S1:S3'!
        if c == b'\'' {
            i += 1;
            let mut name = String::new();
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        name.push('\'');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                let ch = src[i..].chars().next().ok_or("Invalid UTF-8")?;
                name.push(ch);
                i += ch.len_utf8();
            }
            if !closed {
                return Err("Unterminated quoted sheet name".to_owned());
            }
            while i < len && bytes[i] <= 32 {
                i += 1;
            }
            if i < len && bytes[i] == b'!' {
                i += 1;
                let (s0, s1) = split_sheet_3d(name);
                tokens.push(Token::SheetPrefix { s0, s1 });
            } else {
                tokens.push(Token::Ident(Cow::Owned(name)));
            }
            continue;
        }

        // Postfix spill '#' vs Error literal #DIV/0!, #N/A, #SPILL!, #CALC!, etc.
        if c == b'#' {
            let prev_is_ref = tokens
                .last()
                .is_some_and(|t| matches!(t, Token::Ident(_) | Token::RParen));
            let next_is_alpha = i + 1 < len && bytes[i + 1].is_ascii_alphabetic();
            if prev_is_ref || !next_is_alpha {
                tokens.push(Token::Hash);
                i += 1;
                continue;
            }
            let start = i;
            i += 1;
            while i < len {
                let ch = bytes[i];
                if ch.is_ascii_alphanumeric() || ch == b'/' || ch == b'_' {
                    i += 1;
                } else if ch == b'!' || ch == b'?' {
                    i += 1;
                    break;
                } else {
                    break;
                }
            }
            tokens.push(Token::Err(FormulaError::from_code_str(&src[start..i])));
            continue;
        }

        // Number literal
        if c.is_ascii_digit() || (c == b'.' && i + 1 < len && bytes[i + 1].is_ascii_digit()) {
            let start = i;
            let mut seen_dot = c == b'.';
            i += 1;
            while i < len {
                let ch = bytes[i];
                if ch.is_ascii_digit() {
                    i += 1;
                } else if ch == b'.' && !seen_dot && !(i + 1 < len && bytes[i + 1] == b':') {
                    seen_dot = true;
                    i += 1;
                } else if ch == b'E' || ch == b'e' {
                    let next = if i + 1 < len { bytes[i + 1] } else { 0 };
                    if next.is_ascii_digit() || next == b'+' || next == b'-' {
                        i += 1;
                        if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
                            i += 1;
                        }
                        while i < len && bytes[i].is_ascii_digit() {
                            i += 1;
                        }
                    } else {
                        break;
                    }
                } else {
                    break;
                }
            }
            let val: f64 = src[start..i]
                .parse()
                .map_err(|_| "Invalid number literal".to_owned())?;
            tokens.push(Token::Num(val));
            continue;
        }

        match c {
            b'(' => {
                tokens.push(Token::LParen);
                i += 1;
                continue;
            }
            b')' => {
                tokens.push(Token::RParen);
                i += 1;
                continue;
            }
            b'{' => {
                tokens.push(Token::LBrace);
                i += 1;
                continue;
            }
            b'}' => {
                tokens.push(Token::RBrace);
                i += 1;
                continue;
            }
            b',' => {
                tokens.push(Token::Comma);
                i += 1;
                continue;
            }
            b';' => {
                tokens.push(Token::Semi);
                i += 1;
                continue;
            }
            b':' => {
                if i + 1 < len && bytes[i + 1] == b'.' {
                    tokens.push(Token::TrimColon(2));
                    i += 2;
                } else {
                    tokens.push(Token::Colon);
                    i += 1;
                }
                continue;
            }
            b'.' => {
                if i + 2 < len && bytes[i + 1] == b':' && bytes[i + 2] == b'.' {
                    tokens.push(Token::TrimColon(3));
                    i += 3;
                    continue;
                }
                if i + 1 < len && bytes[i + 1] == b':' {
                    tokens.push(Token::TrimColon(1));
                    i += 2;
                    continue;
                }
            }
            b'<' => {
                if i + 1 < len && bytes[i + 1] == b'=' {
                    tokens.push(Token::Op(OpTok::Le));
                    i += 2;
                } else if i + 1 < len && bytes[i + 1] == b'>' {
                    tokens.push(Token::Op(OpTok::Ne));
                    i += 2;
                } else {
                    tokens.push(Token::Op(OpTok::Lt));
                    i += 1;
                }
                continue;
            }
            b'>' => {
                if i + 1 < len && bytes[i + 1] == b'=' {
                    tokens.push(Token::Op(OpTok::Ge));
                    i += 2;
                } else {
                    tokens.push(Token::Op(OpTok::Gt));
                    i += 1;
                }
                continue;
            }
            b'=' => {
                tokens.push(Token::Op(OpTok::Eq));
                i += 1;
                continue;
            }
            b'+' => {
                tokens.push(Token::Op(OpTok::Add));
                i += 1;
                continue;
            }
            b'-' => {
                tokens.push(Token::Op(OpTok::Sub));
                i += 1;
                continue;
            }
            b'*' => {
                tokens.push(Token::Op(OpTok::Mul));
                i += 1;
                continue;
            }
            b'/' => {
                tokens.push(Token::Op(OpTok::Div));
                i += 1;
                continue;
            }
            b'^' => {
                tokens.push(Token::Op(OpTok::Pow));
                i += 1;
                continue;
            }
            b'&' => {
                tokens.push(Token::Op(OpTok::Concat));
                i += 1;
                continue;
            }
            b'%' => {
                tokens.push(Token::Op(OpTok::Percent));
                i += 1;
                continue;
            }
            b'@' => {
                tokens.push(Token::At);
                i += 1;
                continue;
            }
            b'[' => {
                i += 1;
                let start = i;
                let mut depth = 1usize;
                while i < len && depth > 0 {
                    if bytes[i] == b'\'' && i + 1 < len {
                        // Excel escapes special chars inside structured refs with '
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'[' {
                        depth += 1;
                    } else if bytes[i] == b']' {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    i += 1;
                }
                if depth != 0 {
                    return Err("Unterminated structured reference bracket".to_owned());
                }
                let inner = &src[start..i];
                i += 1; // skip closing ']'
                tokens.push(Token::BracketSpec(inner));
                continue;
            }
            _ => {}
        }

        // Ident, CellRef, Unquoted SheetPrefix Sheet1! or Sheet1:Sheet3!
        if c == b'$' || c == b'_' || c.is_ascii_alphabetic() || c >= 0x80 {
            let start = i;
            i += 1;
            while i < len {
                let ch = bytes[i];
                if ch == b'.' && i + 1 < len && bytes[i + 1] == b':' {
                    break;
                }
                if ch == b'$'
                    || ch == b'_'
                    || ch == b'.'
                    || ch.is_ascii_alphanumeric()
                    || ch >= 0x80
                {
                    i += 1;
                } else {
                    break;
                }
            }
            if i < len && bytes[i] == b':' {
                let mut j = i + 1;
                while j < len {
                    let ch = bytes[j];
                    if ch == b'_' || ch == b'.' || ch.is_ascii_alphanumeric() || ch >= 0x80 {
                        j += 1;
                    } else {
                        break;
                    }
                }
                if j < len && bytes[j] == b'!' {
                    let s0 = Cow::Borrowed(&src[start..i]);
                    let s1 = Cow::Borrowed(&src[i + 1..j]);
                    i = j + 1;
                    tokens.push(Token::SheetPrefix { s0, s1: Some(s1) });
                    continue;
                }
            }
            if i < len && bytes[i] == b'!' {
                let s0 = Cow::Borrowed(&src[start..i]);
                i += 1;
                tokens.push(Token::SheetPrefix { s0, s1: None });
                continue;
            }
            let word = &src[start..i];
            let mut look = i;
            while look < len && bytes[look] <= 32 {
                look += 1;
            }
            let followed_by_paren = look < len && bytes[look] == b'(';
            if word.eq_ignore_ascii_case("TRUE") && !followed_by_paren {
                tokens.push(Token::Bool(true));
            } else if word.eq_ignore_ascii_case("FALSE") && !followed_by_paren {
                tokens.push(Token::Bool(false));
            } else {
                tokens.push(Token::Ident(Cow::Borrowed(word)));
            }
            continue;
        }

        return Err(format!("Unexpected byte {c} at position {i}"));
    }

    tokens.push(Token::Eof);
    Ok(tokens)
}
