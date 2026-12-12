//! Zero-dependency linear-time PikeVM regex engine for Excel 365
//! `REGEXTEST`, `REGEXEXTRACT`, and `REGEXREPLACE`.
//!
//! Because execution uses a Thompson NFA / PikeVM with per-step PC deduplication,
//! worst-case runtime is strictly O(text_len * nfa_states) and immune to ReDoS.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

const MAX_NFA_STATES: usize = 10_000;
const MAX_REPEAT_EXPAND: usize = 256;
const MAX_PARSE_DEPTH: usize = 64;
const REGEX_CACHE_LIMIT: usize = 256;

#[derive(Clone, Copy, Debug)]
enum Shorthand {
    Digit,
    NonDigit,
    Word,
    NonWord,
    Space,
    NonSpace,
}

impl Shorthand {
    #[inline]
    fn matches(self, c: char) -> bool {
        match self {
            Self::Digit => c.is_ascii_digit(),
            Self::NonDigit => !c.is_ascii_digit(),
            Self::Word => c.is_alphanumeric() || c == '_',
            Self::NonWord => !(c.is_alphanumeric() || c == '_'),
            Self::Space => c.is_whitespace(),
            Self::NonSpace => !c.is_whitespace(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum AnchorKind {
    Start,
    End,
    WordBoundary,
    NonWordBoundary,
}

#[derive(Clone, Debug)]
struct CharClass {
    negated: bool,
    ranges: Vec<(char, char)>,
    shorthands: Vec<Shorthand>,
}

impl CharClass {
    fn matches(&self, c: char, ci: bool) -> bool {
        let mut hit = false;
        if ci {
            let lc = to_lower_char(c);
            for &(lo, hi) in &self.ranges {
                if (c >= lo && c <= hi) || (lc >= to_lower_char(lo) && lc <= to_lower_char(hi)) {
                    hit = true;
                    break;
                }
            }
        } else {
            for &(lo, hi) in &self.ranges {
                if c >= lo && c <= hi {
                    hit = true;
                    break;
                }
            }
        }
        if !hit {
            for &sh in &self.shorthands {
                if sh.matches(c) {
                    hit = true;
                    break;
                }
            }
        }
        if self.negated { !hit } else { hit }
    }
}

#[inline]
fn to_lower_char(c: char) -> char {
    if c.is_ascii() {
        c.to_ascii_lowercase()
    } else {
        c.to_lowercase().next().unwrap_or(c)
    }
}

#[inline]
fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

#[derive(Clone, Debug)]
enum Inst {
    Char(char),
    Any,
    Class(CharClass),
    Shorthand(Shorthand),
    Anchor(AnchorKind),
    Save(usize),
    Jump(usize),
    Split(usize, usize),
    Match,
}

#[derive(Clone, Debug)]
enum Expr {
    Empty,
    Char(char),
    Any,
    Class(CharClass),
    Shorthand(Shorthand),
    Anchor(AnchorKind),
    Concat(Vec<Expr>),
    Alt(Vec<Expr>),
    Group {
        index: Option<usize>,
        inner: Box<Expr>,
    },
    Repeat {
        inner: Box<Expr>,
        min: usize,
        max: Option<usize>,
        lazy: bool,
    },
}

struct Parser {
    chars: Vec<char>,
    pos: usize,
    groups: usize,
    depth: usize,
}

impl Parser {
    fn new(pattern: &str) -> Self {
        Self {
            chars: pattern.chars().collect(),
            pos: 0,
            groups: 0,
            depth: 0,
        }
    }

    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn next(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.pos += 1;
        Some(c)
    }

    fn parse_alt(&mut self) -> Result<Expr, ()> {
        self.depth += 1;
        if self.depth > MAX_PARSE_DEPTH {
            return Err(());
        }
        let mut branches = vec![self.parse_concat()?];
        while self.peek() == Some('|') {
            self.next();
            branches.push(self.parse_concat()?);
        }
        self.depth -= 1;
        if branches.len() == 1 {
            Ok(branches.pop().unwrap())
        } else {
            Ok(Expr::Alt(branches))
        }
    }

    fn parse_concat(&mut self) -> Result<Expr, ()> {
        let mut items = Vec::new();
        while let Some(c) = self.peek() {
            if c == '|' || c == ')' {
                break;
            }
            items.push(self.parse_quantified()?);
        }
        match items.len() {
            0 => Ok(Expr::Empty),
            1 => Ok(items.pop().unwrap()),
            _ => Ok(Expr::Concat(items)),
        }
    }

    fn parse_quantified(&mut self) -> Result<Expr, ()> {
        let mut atom = self.parse_atom()?;
        while let Some(c) = self.peek() {
            match c {
                '*' => {
                    self.next();
                    let lazy = self.peek() == Some('?');
                    if lazy {
                        self.next();
                    }
                    atom = Expr::Repeat {
                        inner: Box::new(atom),
                        min: 0,
                        max: None,
                        lazy,
                    };
                }
                '+' => {
                    self.next();
                    let lazy = self.peek() == Some('?');
                    if lazy {
                        self.next();
                    }
                    atom = Expr::Repeat {
                        inner: Box::new(atom),
                        min: 1,
                        max: None,
                        lazy,
                    };
                }
                '?' => {
                    self.next();
                    let lazy = self.peek() == Some('?');
                    if lazy {
                        self.next();
                    }
                    atom = Expr::Repeat {
                        inner: Box::new(atom),
                        min: 0,
                        max: Some(1),
                        lazy,
                    };
                }
                '{' => {
                    let saved = self.pos;
                    if let Some((min, max)) = self.try_parse_braces() {
                        if min > MAX_REPEAT_EXPAND || max.is_some_and(|m| m > MAX_REPEAT_EXPAND) {
                            return Err(());
                        }
                        if let Some(m) = max
                            && m < min
                        {
                            return Err(());
                        }
                        let lazy = self.peek() == Some('?');
                        if lazy {
                            self.next();
                        }
                        atom = Expr::Repeat {
                            inner: Box::new(atom),
                            min,
                            max,
                            lazy,
                        };
                    } else {
                        self.pos = saved;
                        break;
                    }
                }
                _ => break,
            }
        }
        Ok(atom)
    }

    fn try_parse_braces(&mut self) -> Option<(usize, Option<usize>)> {
        if self.next() != Some('{') {
            return None;
        }
        let min = self.parse_uint()?;
        match self.peek()? {
            '}' => {
                self.next();
                Some((min, Some(min)))
            }
            ',' => {
                self.next();
                if self.peek() == Some('}') {
                    self.next();
                    Some((min, None))
                } else {
                    let max = self.parse_uint()?;
                    if self.next() == Some('}') {
                        Some((min, Some(max)))
                    } else {
                        None
                    }
                }
            }
            _ => None,
        }
    }

    fn parse_uint(&mut self) -> Option<usize> {
        let start = self.pos;
        let mut val = 0usize;
        while let Some(c) = self.peek() {
            if let Some(d) = c.to_digit(10) {
                self.next();
                val = val.checked_mul(10)?.checked_add(d as usize)?;
            } else {
                break;
            }
        }
        if self.pos == start { None } else { Some(val) }
    }

    fn parse_atom(&mut self) -> Result<Expr, ()> {
        let c = self.next().ok_or(())?;
        match c {
            '^' => Ok(Expr::Anchor(AnchorKind::Start)),
            '$' => Ok(Expr::Anchor(AnchorKind::End)),
            '.' => Ok(Expr::Any),
            '*' | '+' | '?' => Err(()),
            '(' => {
                let mut capture = true;
                if self.peek() == Some('?') {
                    self.next();
                    match self.next() {
                        Some(':') => {
                            capture = false;
                        }
                        _ => return Err(()),
                    }
                }
                let idx = if capture {
                    self.groups += 1;
                    Some(self.groups)
                } else {
                    None
                };
                let inner = self.parse_alt()?;
                if self.next() != Some(')') {
                    return Err(());
                }
                Ok(Expr::Group {
                    index: idx,
                    inner: Box::new(inner),
                })
            }
            '[' => self.parse_class(),
            '\\' => self.parse_escape(),
            other => Ok(Expr::Char(other)),
        }
    }

    fn parse_escape(&mut self) -> Result<Expr, ()> {
        let c = self.next().ok_or(())?;
        match c {
            'd' => Ok(Expr::Shorthand(Shorthand::Digit)),
            'D' => Ok(Expr::Shorthand(Shorthand::NonDigit)),
            'w' => Ok(Expr::Shorthand(Shorthand::Word)),
            'W' => Ok(Expr::Shorthand(Shorthand::NonWord)),
            's' => Ok(Expr::Shorthand(Shorthand::Space)),
            'S' => Ok(Expr::Shorthand(Shorthand::NonSpace)),
            'b' => Ok(Expr::Anchor(AnchorKind::WordBoundary)),
            'B' => Ok(Expr::Anchor(AnchorKind::NonWordBoundary)),
            'n' => Ok(Expr::Char('\n')),
            'r' => Ok(Expr::Char('\r')),
            't' => Ok(Expr::Char('\t')),
            'f' => Ok(Expr::Char('\x0C')),
            'v' => Ok(Expr::Char('\x0B')),
            other => Ok(Expr::Char(other)),
        }
    }

    fn parse_class(&mut self) -> Result<Expr, ()> {
        let mut negated = false;
        if self.peek() == Some('^') {
            self.next();
            negated = true;
        }
        let mut ranges = Vec::new();
        let mut shorthands = Vec::new();
        let mut first = true;
        while let Some(c) = self.peek() {
            if c == ']' && !first {
                self.next();
                return Ok(Expr::Class(CharClass {
                    negated,
                    ranges,
                    shorthands,
                }));
            }
            first = false;
            let item = self.parse_class_item()?;
            match item {
                ClassItem::Shorthand(sh) => shorthands.push(sh),
                ClassItem::Char(lo) => {
                    if self.peek() == Some('-') && self.chars.get(self.pos + 1) != Some(&']') {
                        self.next(); // consume '-'
                        let hi_item = self.parse_class_item()?;
                        match hi_item {
                            ClassItem::Char(hi) if lo <= hi => ranges.push((lo, hi)),
                            _ => return Err(()),
                        }
                    } else {
                        ranges.push((lo, lo));
                    }
                }
            }
        }
        Err(())
    }

    fn parse_class_item(&mut self) -> Result<ClassItem, ()> {
        let c = self.next().ok_or(())?;
        if c == '\\' {
            let esc = self.next().ok_or(())?;
            match esc {
                'd' => Ok(ClassItem::Shorthand(Shorthand::Digit)),
                'D' => Ok(ClassItem::Shorthand(Shorthand::NonDigit)),
                'w' => Ok(ClassItem::Shorthand(Shorthand::Word)),
                'W' => Ok(ClassItem::Shorthand(Shorthand::NonWord)),
                's' => Ok(ClassItem::Shorthand(Shorthand::Space)),
                'S' => Ok(ClassItem::Shorthand(Shorthand::NonSpace)),
                'n' => Ok(ClassItem::Char('\n')),
                'r' => Ok(ClassItem::Char('\r')),
                't' => Ok(ClassItem::Char('\t')),
                'f' => Ok(ClassItem::Char('\x0C')),
                'v' => Ok(ClassItem::Char('\x0B')),
                other => Ok(ClassItem::Char(other)),
            }
        } else {
            Ok(ClassItem::Char(c))
        }
    }
}

enum ClassItem {
    Char(char),
    Shorthand(Shorthand),
}

struct Compiler {
    insts: Vec<Inst>,
}

impl Compiler {
    fn emit(&mut self, inst: Inst) -> Result<usize, ()> {
        if self.insts.len() >= MAX_NFA_STATES {
            return Err(());
        }
        let idx = self.insts.len();
        self.insts.push(inst);
        Ok(idx)
    }

    fn compile_expr(&mut self, expr: &Expr) -> Result<(), ()> {
        match expr {
            Expr::Empty => {}
            Expr::Char(c) => {
                self.emit(Inst::Char(*c))?;
            }
            Expr::Any => {
                self.emit(Inst::Any)?;
            }
            Expr::Class(cc) => {
                self.emit(Inst::Class(cc.clone()))?;
            }
            Expr::Shorthand(sh) => {
                self.emit(Inst::Shorthand(*sh))?;
            }
            Expr::Anchor(ak) => {
                self.emit(Inst::Anchor(*ak))?;
            }
            Expr::Concat(items) => {
                for it in items {
                    self.compile_expr(it)?;
                }
            }
            Expr::Group { index, inner } => {
                if let Some(g) = index {
                    self.emit(Inst::Save(g * 2))?;
                    self.compile_expr(inner)?;
                    self.emit(Inst::Save(g * 2 + 1))?;
                } else {
                    self.compile_expr(inner)?;
                }
            }
            Expr::Alt(branches) => {
                if branches.is_empty() {
                    return Ok(());
                }
                let mut jump_patches = Vec::with_capacity(branches.len());
                for (i, b) in branches.iter().enumerate() {
                    if i + 1 < branches.len() {
                        let split_pc = self.emit(Inst::Split(0, 0))?;
                        let left_start = self.insts.len();
                        self.compile_expr(b)?;
                        let jmp_pc = self.emit(Inst::Jump(0))?;
                        jump_patches.push(jmp_pc);
                        let right_start = self.insts.len();
                        self.insts[split_pc] = Inst::Split(left_start, right_start);
                    } else {
                        self.compile_expr(b)?;
                    }
                }
                let end_pc = self.insts.len();
                for jmp_pc in jump_patches {
                    self.insts[jmp_pc] = Inst::Jump(end_pc);
                }
            }
            Expr::Repeat {
                inner,
                min,
                max,
                lazy,
            } => {
                for _ in 0..*min {
                    self.compile_expr(inner)?;
                }
                match max {
                    None => {
                        let split_pc = self.emit(Inst::Split(0, 0))?;
                        let body_start = self.insts.len();
                        self.compile_expr(inner)?;
                        self.emit(Inst::Jump(split_pc))?;
                        let after = self.insts.len();
                        self.insts[split_pc] = if *lazy {
                            Inst::Split(after, body_start)
                        } else {
                            Inst::Split(body_start, after)
                        };
                    }
                    Some(m) => {
                        for _ in *min..*m {
                            let split_pc = self.emit(Inst::Split(0, 0))?;
                            let body_start = self.insts.len();
                            self.compile_expr(inner)?;
                            let after = self.insts.len();
                            self.insts[split_pc] = if *lazy {
                                Inst::Split(after, body_start)
                            } else {
                                Inst::Split(body_start, after)
                            };
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

pub struct Regex {
    insts: Vec<Inst>,
    num_groups: usize,
    case_insensitive: bool,
    anchored_start: bool,
}

#[derive(Default)]
struct MatchScratch {
    chars: Vec<char>,
    visited: Vec<u32>,
    next_visited: Vec<u32>,
    cur: Vec<usize>,
    next: Vec<usize>,
    stack: Vec<usize>,
}

const NO_SLOT: u32 = u32::MAX;

#[derive(Clone)]
enum Slots {
    Inline([u32; 8]),
    Heap(Vec<u32>),
}

impl Slots {
    #[inline]
    fn new(n_slots: usize) -> Self {
        if n_slots <= 8 {
            Self::Inline([NO_SLOT; 8])
        } else {
            Self::Heap(vec![NO_SLOT; n_slots])
        }
    }

    #[inline]
    fn set(&mut self, idx: usize, val: usize) {
        let v = val as u32;
        match self {
            Self::Inline(arr) => arr[idx] = v,
            Self::Heap(vec) => vec[idx] = v,
        }
    }

    #[inline]
    fn get(&self, idx: usize) -> Option<usize> {
        let v = match self {
            Self::Inline(arr) => arr[idx],
            Self::Heap(vec) => vec[idx],
        };
        if v == NO_SLOT { None } else { Some(v as usize) }
    }
}

#[derive(Clone)]
struct Thread {
    pc: usize,
    slots: Slots,
}

#[derive(Default)]
struct CaptureScratch {
    chars: Vec<char>,
    byte_offsets: Vec<usize>,
    visited: Vec<u32>,
    next_visited: Vec<u32>,
    cur: Vec<Thread>,
    next: Vec<Thread>,
    stack: Vec<(usize, Slots)>,
}

type RegexCacheEntry = (Option<Arc<Regex>>, Option<Arc<Regex>>);

thread_local! {
    static REGEX_CACHE: RefCell<HashMap<String, RegexCacheEntry>> =
        RefCell::new(HashMap::with_capacity(64));
    static MATCH_SCRATCH: RefCell<MatchScratch> = RefCell::new(MatchScratch::default());
    static CAPTURE_SCRATCH: RefCell<CaptureScratch> = RefCell::new(CaptureScratch::default());
}

fn is_anchored_start(expr: &Expr) -> bool {
    match expr {
        Expr::Anchor(AnchorKind::Start) => true,
        Expr::Concat(items) => items.first().is_some_and(is_anchored_start),
        Expr::Group { inner, .. } => is_anchored_start(inner),
        _ => false,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct RegexError;

impl Regex {
    pub fn compile_cached(pattern: &str, case_insensitive: bool) -> Result<Arc<Self>, RegexError> {
        let cached = REGEX_CACHE.with(|cache| {
            let map = cache.borrow();
            map.get(pattern).and_then(|(cs, ci)| {
                if case_insensitive {
                    ci.as_ref().map(Arc::clone)
                } else {
                    cs.as_ref().map(Arc::clone)
                }
            })
        });
        if let Some(rx) = cached {
            return Ok(rx);
        }
        let rx = Arc::new(Self::compile(pattern, case_insensitive)?);
        REGEX_CACHE.with(|cache| {
            let mut map = cache.borrow_mut();
            if map.len() >= REGEX_CACHE_LIMIT {
                map.clear();
            }
            let entry = map.entry(pattern.to_owned()).or_insert((None, None));
            if case_insensitive {
                entry.1 = Some(Arc::clone(&rx));
            } else {
                entry.0 = Some(Arc::clone(&rx));
            }
        });
        Ok(rx)
    }

    pub fn compile(pattern: &str, case_insensitive: bool) -> Result<Self, RegexError> {
        let mut parser = Parser::new(pattern);
        let ast = parser.parse_alt().map_err(|()| RegexError)?;
        if parser.pos != parser.chars.len() {
            return Err(RegexError);
        }
        let anchored_start = is_anchored_start(&ast);
        let mut compiler = Compiler {
            insts: Vec::with_capacity(32),
        };
        compiler.emit(Inst::Save(0)).map_err(|()| RegexError)?;
        compiler.compile_expr(&ast).map_err(|()| RegexError)?;
        compiler.emit(Inst::Save(1)).map_err(|()| RegexError)?;
        compiler.emit(Inst::Match).map_err(|()| RegexError)?;
        Ok(Self {
            insts: compiler.insts,
            num_groups: parser.groups,
            case_insensitive,
            anchored_start,
        })
    }

    pub fn is_match(&self, text: &str) -> bool {
        MATCH_SCRATCH.with(|cell| {
            let mut sc = cell.borrow_mut();
            sc.chars.clear();
            sc.chars.extend(text.chars());
            let n_insts = self.insts.len();
            if sc.visited.len() < n_insts {
                sc.visited.resize(n_insts, 0);
                sc.next_visited.resize(n_insts, 0);
            }
            sc.visited[..n_insts].fill(0);
            sc.next_visited[..n_insts].fill(0);
            sc.cur.clear();
            sc.next.clear();
            let mut gen_id = 1u32;
            let mut next_gen = 1u32;
            let len = sc.chars.len();

            let MatchScratch {
                chars,
                visited,
                next_visited,
                cur,
                next,
                stack,
            } = &mut *sc;

            for sp in 0..=len {
                if !self.anchored_start || sp == 0 {
                    gen_id = gen_id.wrapping_add(1);
                    if gen_id == 0 {
                        visited[..n_insts].fill(0);
                        gen_id = 1;
                    }
                    self.add_pc(0, chars, sp, visited, gen_id, cur, stack);
                }
                if cur.is_empty() {
                    if self.anchored_start {
                        return false;
                    }
                    continue;
                }
                next.clear();
                next_gen = next_gen.wrapping_add(1);
                if next_gen == 0 {
                    next_visited[..n_insts].fill(0);
                    next_gen = 1;
                }
                let ch_opt = chars.get(sp).copied();

                for &pc in cur.iter() {
                    match &self.insts[pc] {
                        Inst::Match => return true,
                        Inst::Char(expected) => {
                            if let Some(c) = ch_opt {
                                let ok = if self.case_insensitive {
                                    c == *expected || to_lower_char(c) == to_lower_char(*expected)
                                } else {
                                    c == *expected
                                };
                                if ok {
                                    self.add_pc(
                                        pc + 1,
                                        chars,
                                        sp + 1,
                                        next_visited,
                                        next_gen,
                                        next,
                                        stack,
                                    );
                                }
                            }
                        }
                        Inst::Any => {
                            if let Some(c) = ch_opt
                                && c != '\n'
                            {
                                self.add_pc(
                                    pc + 1,
                                    chars,
                                    sp + 1,
                                    next_visited,
                                    next_gen,
                                    next,
                                    stack,
                                );
                            }
                        }
                        Inst::Class(cc) => {
                            if let Some(c) = ch_opt
                                && cc.matches(c, self.case_insensitive)
                            {
                                self.add_pc(
                                    pc + 1,
                                    chars,
                                    sp + 1,
                                    next_visited,
                                    next_gen,
                                    next,
                                    stack,
                                );
                            }
                        }
                        Inst::Shorthand(sh) => {
                            if let Some(c) = ch_opt
                                && sh.matches(c)
                            {
                                self.add_pc(
                                    pc + 1,
                                    chars,
                                    sp + 1,
                                    next_visited,
                                    next_gen,
                                    next,
                                    stack,
                                );
                            }
                        }
                        Inst::Anchor(_) | Inst::Save(_) | Inst::Jump(_) | Inst::Split(_, _) => {}
                    }
                }
                cur.clear();
                std::mem::swap(cur, next);
            }
            false
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn add_pc(
        &self,
        pc: usize,
        chars: &[char],
        sp: usize,
        visited: &mut [u32],
        gen_id: u32,
        out: &mut Vec<usize>,
        stack: &mut Vec<usize>,
    ) {
        stack.clear();
        stack.push(pc);
        while let Some(cur_pc) = stack.pop() {
            if visited[cur_pc] == gen_id {
                continue;
            }
            visited[cur_pc] = gen_id;
            match &self.insts[cur_pc] {
                Inst::Jump(target) => stack.push(*target),
                Inst::Split(a, b) => {
                    stack.push(*b);
                    stack.push(*a);
                }
                Inst::Save(_) => stack.push(cur_pc + 1),
                Inst::Anchor(ak) => {
                    let ok = match ak {
                        AnchorKind::Start => sp == 0,
                        AnchorKind::End => sp == chars.len(),
                        AnchorKind::WordBoundary => {
                            let left = sp > 0 && is_word_char(chars[sp - 1]);
                            let right = sp < chars.len() && is_word_char(chars[sp]);
                            left != right
                        }
                        AnchorKind::NonWordBoundary => {
                            let left = sp > 0 && is_word_char(chars[sp - 1]);
                            let right = sp < chars.len() && is_word_char(chars[sp]);
                            left == right
                        }
                    };
                    if ok {
                        stack.push(cur_pc + 1);
                    }
                }
                _ => out.push(cur_pc),
            }
        }
    }

    /// Returns byte-offset spans `(start_byte, end_byte)` for group 0 and all capture groups.
    pub fn find_captures(&self, text: &str) -> Option<Vec<Option<(usize, usize)>>> {
        CAPTURE_SCRATCH.with(|cell| {
            let sc = &mut *cell.borrow_mut();
            fill_chars_and_offsets(text, &mut sc.chars, &mut sc.byte_offsets);
            self.find_captures_from(sc, 0).map(|(spans, _)| spans)
        })
    }

    /// Returns all non-overlapping matches as byte-offset capture vectors.
    pub fn find_all_captures(&self, text: &str) -> Vec<Vec<Option<(usize, usize)>>> {
        CAPTURE_SCRATCH.with(|cell| {
            let sc = &mut *cell.borrow_mut();
            fill_chars_and_offsets(text, &mut sc.chars, &mut sc.byte_offsets);
            let mut results = Vec::new();
            let mut pos = 0usize;
            let len = sc.chars.len();
            while pos <= len {
                let Some((spans, end_char)) = self.find_captures_from(sc, pos) else {
                    break;
                };
                let start_char = spans[0]
                    .map(|(sb, _)| sc.byte_offsets.binary_search(&sb).unwrap_or(pos))
                    .unwrap_or(pos);
                results.push(spans);
                if end_char > start_char {
                    pos = end_char;
                } else {
                    pos = end_char + 1;
                }
            }
            results
        })
    }

    #[allow(clippy::type_complexity)]
    fn find_captures_from(
        &self,
        sc: &mut CaptureScratch,
        start_pos: usize,
    ) -> Option<(Vec<Option<(usize, usize)>>, usize)> {
        if self.anchored_start && start_pos > 0 {
            return None;
        }
        let n_slots = (self.num_groups + 1) * 2;
        let n_insts = self.insts.len();
        if sc.visited.len() < n_insts {
            sc.visited.resize(n_insts, 0);
            sc.next_visited.resize(n_insts, 0);
        }
        sc.visited[..n_insts].fill(0);
        sc.next_visited[..n_insts].fill(0);
        sc.cur.clear();
        sc.next.clear();
        let mut gen_id = 1u32;
        let mut next_gen = 1u32;
        let mut best: Option<Slots> = None;

        let CaptureScratch {
            chars,
            byte_offsets,
            visited,
            next_visited,
            cur,
            next,
            stack,
        } = sc;

        for sp in start_pos..=chars.len() {
            gen_id = gen_id.wrapping_add(1);
            if gen_id == 0 {
                visited[..n_insts].fill(0);
                gen_id = 1;
            }
            if best.is_none() && (!self.anchored_start || sp == 0) {
                self.add_thread(
                    0,
                    Slots::new(n_slots),
                    chars,
                    sp,
                    visited,
                    gen_id,
                    cur,
                    stack,
                );
            }
            if cur.is_empty() && (best.is_some() || self.anchored_start) {
                break;
            }
            next.clear();
            next_gen = next_gen.wrapping_add(1);
            if next_gen == 0 {
                next_visited[..n_insts].fill(0);
                next_gen = 1;
            }
            let ch_opt = chars.get(sp).copied();

            for t in cur.drain(..) {
                match &self.insts[t.pc] {
                    Inst::Match => {
                        best = Some(t.slots);
                        break;
                    }
                    Inst::Char(expected) => {
                        if let Some(c) = ch_opt {
                            let ok = if self.case_insensitive {
                                c == *expected || to_lower_char(c) == to_lower_char(*expected)
                            } else {
                                c == *expected
                            };
                            if ok {
                                self.add_thread(
                                    t.pc + 1,
                                    t.slots,
                                    chars,
                                    sp + 1,
                                    next_visited,
                                    next_gen,
                                    next,
                                    stack,
                                );
                            }
                        }
                    }
                    Inst::Any => {
                        if let Some(c) = ch_opt
                            && c != '\n'
                        {
                            self.add_thread(
                                t.pc + 1,
                                t.slots,
                                chars,
                                sp + 1,
                                next_visited,
                                next_gen,
                                next,
                                stack,
                            );
                        }
                    }
                    Inst::Class(cc) => {
                        if let Some(c) = ch_opt
                            && cc.matches(c, self.case_insensitive)
                        {
                            self.add_thread(
                                t.pc + 1,
                                t.slots,
                                chars,
                                sp + 1,
                                next_visited,
                                next_gen,
                                next,
                                stack,
                            );
                        }
                    }
                    Inst::Shorthand(sh) => {
                        if let Some(c) = ch_opt
                            && sh.matches(c)
                        {
                            self.add_thread(
                                t.pc + 1,
                                t.slots,
                                chars,
                                sp + 1,
                                next_visited,
                                next_gen,
                                next,
                                stack,
                            );
                        }
                    }
                    Inst::Anchor(_) | Inst::Save(_) | Inst::Jump(_) | Inst::Split(_, _) => {}
                }
            }
            std::mem::swap(cur, next);
            if best.is_some() && cur.is_empty() {
                break;
            }
        }

        let slots = best?;
        let end_char = slots.get(1).unwrap_or(start_pos);
        let mut spans = Vec::with_capacity(self.num_groups + 1);
        for g in 0..=self.num_groups {
            let s = slots.get(g * 2);
            let e = slots.get(g * 2 + 1);
            spans.push(match (s, e) {
                (Some(si), Some(ei)) => Some((byte_offsets[si], byte_offsets[ei])),
                _ => None,
            });
        }
        Some((spans, end_char))
    }

    #[allow(clippy::too_many_arguments)]
    fn add_thread(
        &self,
        pc: usize,
        slots: Slots,
        chars: &[char],
        sp: usize,
        visited: &mut [u32],
        gen_id: u32,
        out: &mut Vec<Thread>,
        stack: &mut Vec<(usize, Slots)>,
    ) {
        stack.clear();
        stack.push((pc, slots));
        while let Some((cur_pc, mut cur_slots)) = stack.pop() {
            if visited[cur_pc] == gen_id {
                continue;
            }
            visited[cur_pc] = gen_id;
            match &self.insts[cur_pc] {
                Inst::Jump(target) => {
                    stack.push((*target, cur_slots));
                }
                Inst::Split(a, b) => {
                    // Push b first so a is popped first (higher priority)
                    stack.push((*b, cur_slots.clone()));
                    stack.push((*a, cur_slots));
                }
                Inst::Save(slot) => {
                    cur_slots.set(*slot, sp);
                    stack.push((cur_pc + 1, cur_slots));
                }
                Inst::Anchor(ak) => {
                    let ok = match ak {
                        AnchorKind::Start => sp == 0,
                        AnchorKind::End => sp == chars.len(),
                        AnchorKind::WordBoundary => {
                            let left = sp > 0 && is_word_char(chars[sp - 1]);
                            let right = sp < chars.len() && is_word_char(chars[sp]);
                            left != right
                        }
                        AnchorKind::NonWordBoundary => {
                            let left = sp > 0 && is_word_char(chars[sp - 1]);
                            let right = sp < chars.len() && is_word_char(chars[sp]);
                            left == right
                        }
                    };
                    if ok {
                        stack.push((cur_pc + 1, cur_slots));
                    }
                }
                _ => {
                    out.push(Thread {
                        pc: cur_pc,
                        slots: cur_slots,
                    });
                }
            }
        }
    }
}

fn fill_chars_and_offsets(text: &str, chars: &mut Vec<char>, offsets: &mut Vec<usize>) {
    chars.clear();
    offsets.clear();
    for (b_idx, ch) in text.char_indices() {
        offsets.push(b_idx);
        chars.push(ch);
    }
    offsets.push(text.len());
}

pub fn expand_replacement(template: &str, text: &str, spans: &[Option<(usize, usize)>]) -> String {
    let bytes = template.as_bytes();
    let mut out = String::with_capacity(template.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'$' && i + 1 < bytes.len() {
            let nxt = bytes[i + 1];
            if nxt == b'$' {
                out.push('$');
                i += 2;
                continue;
            }
            if nxt == b'&' {
                if let Some(Some((s, e))) = spans.first() {
                    out.push_str(&text[*s..*e]);
                }
                i += 2;
                continue;
            }
            if nxt.is_ascii_digit() {
                let mut idx = (nxt - b'0') as usize;
                let mut consumed = 2usize;
                if i + 2 < bytes.len() && bytes[i + 2].is_ascii_digit() {
                    let two = idx * 10 + ((bytes[i + 2] - b'0') as usize);
                    if two < spans.len() {
                        idx = two;
                        consumed = 3;
                    }
                }
                if let Some(Some((s, e))) = spans.get(idx) {
                    out.push_str(&text[*s..*e]);
                }
                i += consumed;
                continue;
            }
        }
        let ch = template[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}
