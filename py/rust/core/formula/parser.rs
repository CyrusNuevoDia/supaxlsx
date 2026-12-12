use super::functions::resolve_fn_target;
use super::lexer::{OpTok, Token, tokenize_formula};
use super::types::{
    Ast, BinaryOp, EXCEL_MAX_COLS, EXCEL_MAX_ROWS, FormulaScalar, SheetRef, UnaryOp,
};

pub fn try_parse_cell_ref(raw: &str) -> Option<(usize, usize)> {
    let b = raw.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    if i < len && b[i] == b'$' {
        i += 1;
    }
    let col_start = i;
    let mut col = 0usize;
    while i < len {
        let c = b[i];
        if c.is_ascii_uppercase() {
            col = col * 26 + ((c - b'A' + 1) as usize);
            i += 1;
        } else if c.is_ascii_lowercase() {
            col = col * 26 + ((c - b'a' + 1) as usize);
            i += 1;
        } else {
            break;
        }
    }
    let col_len = i - col_start;
    if col_len == 0 || col_len > 3 || col == 0 || col > EXCEL_MAX_COLS || i >= len {
        return None;
    }
    if b[i] == b'$' {
        i += 1;
    }
    if i >= len || len - i > 7 {
        return None;
    }
    let mut row = 0usize;
    while i < len {
        let d = b[i].wrapping_sub(b'0');
        if d > 9 {
            return None;
        }
        row = row * 10 + (d as usize);
        i += 1;
    }
    if row == 0 || row > EXCEL_MAX_ROWS {
        return None;
    }
    Some((row - 1, col - 1))
}

fn try_parse_col_only(raw: &str) -> Option<usize> {
    let b = raw.as_bytes();
    let start = usize::from(!b.is_empty() && b[0] == b'$');
    let letters = &b[start..];
    if letters.is_empty() || letters.len() > 3 {
        return None;
    }
    let mut col = 0usize;
    for &c in letters {
        if c.is_ascii_uppercase() {
            col = col * 26 + ((c - b'A' + 1) as usize);
        } else if c.is_ascii_lowercase() {
            col = col * 26 + ((c - b'a' + 1) as usize);
        } else {
            return None;
        }
    }
    if col == 0 || col > EXCEL_MAX_COLS {
        None
    } else {
        Some(col - 1)
    }
}

fn try_parse_row_only(tok: &Token<'_>) -> Option<usize> {
    match tok {
        Token::Num(n) => {
            if n.is_finite() && *n >= 1.0 && *n <= (EXCEL_MAX_ROWS as f64) && n.fract() == 0.0 {
                Some((*n as usize) - 1)
            } else {
                None
            }
        }
        Token::Ident(s) => {
            let clean = s.strip_prefix('$').unwrap_or(s.as_ref());
            let r = clean.parse::<usize>().ok()?;
            if (1..=EXCEL_MAX_ROWS).contains(&r) {
                Some(r - 1)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn infix_bp(tok: &Token<'_>) -> Option<(u8, u8)> {
    match tok {
        Token::Colon | Token::TrimColon(_) => Some((80, 81)),
        Token::Space => Some((75, 76)),
        Token::Op(op) => match op {
            OpTok::Eq | OpTok::Ne | OpTok::Lt | OpTok::Le | OpTok::Gt | OpTok::Ge => Some((10, 11)),
            OpTok::Concat => Some((20, 21)),
            OpTok::Add | OpTok::Sub => Some((30, 31)),
            OpTok::Mul | OpTok::Div => Some((40, 41)),
            OpTok::Pow => Some((50, 51)),
            OpTok::Percent => None,
        },
        _ => None,
    }
}

struct Parser<'a> {
    tokens: Vec<Token<'a>>,
    pos: usize,
    depth: usize,
}

impl<'a> Parser<'a> {
    #[inline]
    fn peek(&self) -> &Token<'a> {
        self.tokens.get(self.pos).unwrap_or(&Token::Eof)
    }

    #[inline]
    fn peek_next(&self) -> Option<&Token<'a>> {
        self.tokens.get(self.pos + 1)
    }

    #[inline]
    fn next(&mut self) -> Token<'a> {
        if self.pos < self.tokens.len() {
            let tok = std::mem::replace(&mut self.tokens[self.pos], Token::Eof);
            self.pos += 1;
            tok
        } else {
            Token::Eof
        }
    }

    fn expect(
        &mut self,
        check: impl Fn(&Token<'a>) -> bool,
        msg: &str,
    ) -> Result<Token<'a>, String> {
        if !check(self.peek()) {
            return Err(msg.to_owned());
        }
        Ok(self.next())
    }

    fn parse_expr(&mut self, min_bp: u8) -> Result<Ast, String> {
        self.depth += 1;
        if self.depth > 128 {
            return Err("Expression nesting exceeds limit".to_owned());
        }
        let res = self.parse_expr_inner(min_bp);
        self.depth -= 1;
        res
    }

    fn parse_expr_inner(&mut self, min_bp: u8) -> Result<Ast, String> {
        let mut lhs = self.parse_prefix()?;
        loop {
            match self.peek() {
                Token::Hash if 95 >= min_bp => {
                    self.next();
                    lhs = Ast::Spill {
                        target: Box::new(lhs),
                    };
                    continue;
                }
                Token::LParen if 92 >= min_bp => {
                    self.next();
                    let args = self.parse_arg_list()?;
                    lhs = Ast::Invoke {
                        callee: Box::new(lhs),
                        args,
                    };
                    continue;
                }
                Token::Op(OpTok::Percent) if 70 >= min_bp => {
                    self.next();
                    lhs = Ast::Percent { arg: Box::new(lhs) };
                    continue;
                }
                _ => {}
            }

            if matches!(self.peek(), Token::Space) {
                let ok_next = self.peek_next().is_some_and(|nt| {
                    matches!(
                        nt,
                        Token::Ident(_)
                            | Token::BracketSpec(_)
                            | Token::SheetPrefix { .. }
                            | Token::LParen
                    )
                });
                if !ok_next {
                    self.next();
                    continue;
                }
            }

            let Some((l_bp, r_bp)) = infix_bp(self.peek()) else {
                break;
            };
            if l_bp < min_bp {
                break;
            }
            let op_tok = self.next();

            if let Token::Colon | Token::TrimColon(_) = op_tok {
                let rhs = self.parse_expr(r_bp)?;
                let range_ast = combine_range(lhs, rhs)?;
                lhs = match op_tok {
                    Token::TrimColon(mode) => wrap_trim_range(range_ast, mode),
                    _ => range_ast,
                };
                continue;
            }

            let op = match op_tok {
                Token::Space => BinaryOp::Intersect,
                Token::Op(OpTok::Eq) => BinaryOp::Eq,
                Token::Op(OpTok::Ne) => BinaryOp::Ne,
                Token::Op(OpTok::Lt) => BinaryOp::Lt,
                Token::Op(OpTok::Le) => BinaryOp::Le,
                Token::Op(OpTok::Gt) => BinaryOp::Gt,
                Token::Op(OpTok::Ge) => BinaryOp::Ge,
                Token::Op(OpTok::Concat) => BinaryOp::Concat,
                Token::Op(OpTok::Add) => BinaryOp::Add,
                Token::Op(OpTok::Sub) => BinaryOp::Sub,
                Token::Op(OpTok::Mul) => BinaryOp::Mul,
                Token::Op(OpTok::Div) => BinaryOp::Div,
                Token::Op(OpTok::Pow) => BinaryOp::Pow,
                _ => return Err("Unexpected infix operator".to_owned()),
            };
            let rhs = self.parse_expr(r_bp)?;
            lhs = Ast::Binary {
                op,
                left: Box::new(lhs),
                right: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_prefix(&mut self) -> Result<Ast, String> {
        let tok = self.next();
        match tok {
            Token::Num(v) => {
                if matches!(self.peek(), Token::Colon | Token::TrimColon(_)) {
                    let op_tok = self.next();
                    let row1 = try_parse_row_only(&Token::Num(v))
                        .ok_or_else(|| "Invalid full-row reference start".to_owned())?;
                    let rhs_tok = self.next();
                    let row2 = try_parse_row_only(&rhs_tok)
                        .ok_or_else(|| "Invalid full-row reference end".to_owned())?;
                    let range_ast = Ast::Range {
                        sheet: None,
                        r0: row1.min(row2),
                        c0: 0,
                        r1: row1.max(row2),
                        c1: EXCEL_MAX_COLS - 1,
                    };
                    return Ok(match op_tok {
                        Token::TrimColon(mode) => wrap_trim_range(range_ast, mode),
                        _ => range_ast,
                    });
                }
                Ok(Ast::Lit(FormulaScalar::Number(v)))
            }
            Token::Str(s) => Ok(Ast::Lit(FormulaScalar::Str(s))),
            Token::Bool(b) => Ok(Ast::Lit(FormulaScalar::Bool(b))),
            Token::Err(e) => Ok(Ast::Lit(FormulaScalar::Error(e))),
            Token::Op(OpTok::Add) => {
                let arg = self.parse_expr(60)?;
                Ok(Ast::Unary {
                    op: UnaryOp::Plus,
                    arg: Box::new(arg),
                })
            }
            Token::Op(OpTok::Sub) => {
                let arg = self.parse_expr(60)?;
                Ok(Ast::Unary {
                    op: UnaryOp::Minus,
                    arg: Box::new(arg),
                })
            }
            Token::At => {
                let arg = self.parse_expr(72)?;
                Ok(Ast::Unary {
                    op: UnaryOp::ImplicitIntersect,
                    arg: Box::new(arg),
                })
            }
            Token::LParen => {
                let first = self.parse_expr(0)?;
                if matches!(self.peek(), Token::Comma) {
                    let mut areas = vec![first];
                    while matches!(self.peek(), Token::Comma) {
                        self.next();
                        areas.push(self.parse_expr(0)?);
                    }
                    self.expect(|t| matches!(t, Token::RParen), "Expected ')'")?;
                    return Ok(Ast::Union { areas });
                }
                self.expect(|t| matches!(t, Token::RParen), "Expected ')'")?;
                Ok(first)
            }
            Token::BracketSpec(spec) => Ok(Ast::StructuredRef {
                table: None,
                spec: spec.to_owned(),
            }),
            Token::LBrace => self.parse_array_lit(),
            Token::SheetPrefix { s0, s1 } => {
                let sref = SheetRef {
                    sheet_start: s0.into_owned(),
                    sheet_end: s1.map(|x| x.into_owned()),
                };
                match self.next() {
                    Token::Num(v) => {
                        let r0 = try_parse_row_only(&Token::Num(v))
                            .ok_or_else(|| "Invalid sheet row ref".to_owned())?;
                        let op_tok = self.expect(
                            |t| matches!(t, Token::Colon | Token::TrimColon(_)),
                            "Expected ':' after row",
                        )?;
                        let rhs = self.next();
                        let r1 = try_parse_row_only(&rhs)
                            .ok_or_else(|| "Invalid sheet row ref end".to_owned())?;
                        let range_ast = Ast::Range {
                            sheet: Some(sref),
                            r0: r0.min(r1),
                            c0: 0,
                            r1: r0.max(r1),
                            c1: EXCEL_MAX_COLS - 1,
                        };
                        Ok(match op_tok {
                            Token::TrimColon(mode) => wrap_trim_range(range_ast, mode),
                            _ => range_ast,
                        })
                    }
                    Token::Ident(name) => Ok(self.resolve_ident_with_sheet(Some(sref), &name)),
                    _ => Err("Expected reference after sheet prefix".to_owned()),
                }
            }
            Token::Ident(name) => {
                if matches!(self.peek(), Token::LParen) {
                    self.next();
                    let args = self.parse_arg_list()?;
                    return Ok(Ast::Call {
                        target: resolve_fn_target(&name),
                        args,
                    });
                }
                if let Token::BracketSpec(_) = self.peek()
                    && let Token::BracketSpec(spec) = self.next()
                {
                    return Ok(Ast::StructuredRef {
                        table: Some(name.into_owned()),
                        spec: spec.to_owned(),
                    });
                }
                Ok(self.resolve_ident_with_sheet(None, &name))
            }
            _ => Err("Unexpected token in formula".to_owned()),
        }
    }

    fn parse_arg_list(&mut self) -> Result<Vec<Ast>, String> {
        let mut args = Vec::new();
        if !matches!(self.peek(), Token::RParen) {
            loop {
                if matches!(self.peek(), Token::Comma) {
                    args.push(Ast::Lit(FormulaScalar::Empty));
                } else {
                    args.push(self.parse_expr(0)?);
                }
                if matches!(self.peek(), Token::Comma) {
                    self.next();
                    if matches!(self.peek(), Token::RParen) {
                        args.push(Ast::Lit(FormulaScalar::Empty));
                        break;
                    }
                } else {
                    break;
                }
            }
        }
        self.expect(|t| matches!(t, Token::RParen), "Expected ')'")?;
        Ok(args)
    }

    fn resolve_ident_with_sheet(&self, sheet: Option<SheetRef>, raw: &str) -> Ast {
        if let Some((row, col)) = try_parse_cell_ref(raw) {
            return Ast::Cell { sheet, row, col };
        }
        Ast::Name {
            sheet,
            name: raw.to_ascii_uppercase(),
        }
    }

    fn parse_array_lit(&mut self) -> Result<Ast, String> {
        let mut rows: Vec<Vec<Ast>> = Vec::new();
        let mut cur_row: Vec<Ast> = Vec::new();
        if !matches!(self.peek(), Token::RBrace) {
            loop {
                cur_row.push(self.parse_expr(0)?);
                match self.peek() {
                    Token::Comma => {
                        self.next();
                    }
                    Token::Semi => {
                        self.next();
                        rows.push(cur_row);
                        cur_row = Vec::new();
                    }
                    _ => break,
                }
            }
            rows.push(cur_row);
        }
        self.expect(|t| matches!(t, Token::RBrace), "Expected '}'")?;
        Ok(Ast::Array { rows })
    }
}

fn wrap_trim_range(range_ast: Ast, mode: u8) -> Ast {
    let m = f64::from(mode);
    Ast::Call {
        target: resolve_fn_target("TRIMRANGE"),
        args: vec![
            range_ast,
            Ast::Lit(FormulaScalar::Number(m)),
            Ast::Lit(FormulaScalar::Number(m)),
        ],
    }
}

fn combine_range(lhs: Ast, rhs: Ast) -> Result<Ast, String> {
    match (lhs, rhs) {
        (
            Ast::Cell {
                sheet: ls,
                row: lr,
                col: lc,
            },
            Ast::Cell {
                sheet: _,
                row: rr,
                col: rc,
            },
        ) => Ok(Ast::Range {
            sheet: ls,
            r0: lr.min(rr),
            c0: lc.min(rc),
            r1: lr.max(rr),
            c1: lc.max(rc),
        }),
        (
            Ast::Name {
                sheet: ls,
                name: ln,
            },
            Ast::Name { sheet: _, name: rn },
        ) if try_parse_col_only(&ln).is_some() && try_parse_col_only(&rn).is_some() => {
            let c0 = try_parse_col_only(&ln).unwrap();
            let c1 = try_parse_col_only(&rn).unwrap();
            Ok(Ast::Range {
                sheet: ls,
                r0: 0,
                c0: c0.min(c1),
                r1: EXCEL_MAX_ROWS - 1,
                c1: c0.max(c1),
            })
        }
        (
            Ast::Cell {
                sheet: ls,
                row: lr,
                col: lc,
            },
            Ast::Range { r1, c1, .. },
        ) => Ok(Ast::Range {
            sheet: ls,
            r0: lr.min(r1),
            c0: lc.min(c1),
            r1: lr.max(r1),
            c1: lc.max(c1),
        }),
        (lhs, rhs) if matches!(lhs, Ast::Spill { .. }) || matches!(rhs, Ast::Spill { .. }) => {
            Ok(Ast::Binary {
                op: BinaryOp::Range,
                left: Box::new(lhs),
                right: Box::new(rhs),
            })
        }
        _ => Err("Invalid range ':' operands".to_owned()),
    }
}

pub fn parse_formula_ast(formula: &str) -> Result<Ast, String> {
    let tokens = tokenize_formula(formula)?;
    let mut parser = Parser {
        tokens,
        pos: 0,
        depth: 0,
    };
    let ast = parser.parse_expr(0)?;
    if !matches!(parser.peek(), Token::Eof) {
        return Err("Unexpected trailing tokens in formula".to_owned());
    }
    Ok(ast)
}
