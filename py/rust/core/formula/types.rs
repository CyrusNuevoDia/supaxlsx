use std::collections::HashMap;
use std::sync::Arc;

pub const EXCEL_MAX_ROWS: usize = 1_048_576;
pub const EXCEL_MAX_COLS: usize = 16_384;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FormulaError {
    Null,
    Div0,
    Value,
    Ref,
    Name,
    Num,
    Na,
    Spill,
    Calc,
}

impl FormulaError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Null => "#NULL!",
            Self::Div0 => "#DIV/0!",
            Self::Value => "#VALUE!",
            Self::Ref => "#REF!",
            Self::Name => "#NAME?",
            Self::Num => "#NUM!",
            Self::Na => "#N/A",
            Self::Spill => "#SPILL!",
            Self::Calc => "#CALC!",
        }
    }

    pub fn from_code_str(s: &str) -> Self {
        if s.eq_ignore_ascii_case("#NULL!") {
            Self::Null
        } else if s.eq_ignore_ascii_case("#DIV/0!") {
            Self::Div0
        } else if s.eq_ignore_ascii_case("#REF!") {
            Self::Ref
        } else if s.eq_ignore_ascii_case("#NAME?") {
            Self::Name
        } else if s.eq_ignore_ascii_case("#NUM!") {
            Self::Num
        } else if s.eq_ignore_ascii_case("#N/A") {
            Self::Na
        } else if s.eq_ignore_ascii_case("#SPILL!") {
            Self::Spill
        } else if s.eq_ignore_ascii_case("#CALC!") {
            Self::Calc
        } else {
            Self::Value
        }
    }

    pub fn error_type_code(self) -> i64 {
        match self {
            Self::Null => 1,
            Self::Div0 => 2,
            Self::Value => 3,
            Self::Ref => 4,
            Self::Name => 5,
            Self::Num => 6,
            Self::Na => 7,
            Self::Spill => 9,
            Self::Calc => 14,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum FormulaScalar {
    Empty,
    Number(f64),
    Bool(bool),
    Str(String),
    Error(FormulaError),
}

#[derive(Clone, Debug, PartialEq)]
pub struct ArrayVal {
    pub rows: usize,
    pub cols: usize,
    pub items: Vec<FormulaScalar>,
}

#[derive(Clone, Debug)]
pub struct LambdaVal {
    pub params: Vec<String>,
    pub body: Arc<Ast>,
    pub closure: HashMap<String, Option<FormulaValue>>,
    pub sheet: usize,
}

#[derive(Clone, Debug)]
pub enum FormulaValue {
    Scalar(FormulaScalar),
    Array(ArrayVal),
    Lambda(Box<LambdaVal>),
}

impl FormulaValue {
    #[inline]
    pub fn into_scalar(self) -> FormulaScalar {
        match self {
            Self::Scalar(s) => s,
            Self::Array(mut a) => {
                if a.items.is_empty() {
                    FormulaScalar::Empty
                } else {
                    a.items.swap_remove(0)
                }
            }
            Self::Lambda(_) => FormulaScalar::Error(FormulaError::Calc),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SheetRef {
    pub sheet_start: String,
    pub sheet_end: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnaryOp {
    Plus,
    Minus,
    ImplicitIntersect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BinaryOp {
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
    Range,
    Intersect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FnModule {
    Core,
    Finance,
    Date,
    Stats,
    Math,
    TextLookup,
    Distributions,
    Engineering,
    Bonds,
    Extra,
}

#[derive(Clone, Debug)]
pub enum FnTarget {
    Builtin {
        name: &'static str,
        module: FnModule,
    },
    Dynamic(String),
}

impl FnTarget {
    #[inline]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Builtin { name, .. } => name,
            Self::Dynamic(s) => s.as_str(),
        }
    }
}

#[derive(Clone, Debug)]
pub enum Ast {
    Lit(FormulaScalar),
    Cell {
        sheet: Option<SheetRef>,
        row: usize,
        col: usize,
    },
    Range {
        sheet: Option<SheetRef>,
        r0: usize,
        c0: usize,
        r1: usize,
        c1: usize,
    },
    Name {
        sheet: Option<SheetRef>,
        name: String,
    },
    StructuredRef {
        table: Option<String>,
        spec: String,
    },
    Union {
        areas: Vec<Ast>,
    },
    Array {
        rows: Vec<Vec<Ast>>,
    },
    Unary {
        op: UnaryOp,
        arg: Box<Ast>,
    },
    Percent {
        arg: Box<Ast>,
    },
    Spill {
        target: Box<Ast>,
    },
    Binary {
        op: BinaryOp,
        left: Box<Ast>,
        right: Box<Ast>,
    },
    Call {
        target: FnTarget,
        args: Vec<Ast>,
    },
    Invoke {
        callee: Box<Ast>,
        args: Vec<Ast>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CellCoord {
    pub sheet: usize,
    pub sheet_name: String,
    pub row: usize,
    pub col: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpillRange {
    pub sheet: usize,
    pub r0: usize,
    pub c0: usize,
    pub r1: usize,
    pub c1: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct ResolvedRange {
    pub sheet_start: usize,
    pub sheet_end: usize,
    pub r0: usize,
    pub c0: usize,
    pub r1: usize,
    pub c1: usize,
}
