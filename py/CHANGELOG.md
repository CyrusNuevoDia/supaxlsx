# Changelog

## [0.0.3](https://github.com/CyrusNuevoDia/supaxlsx/compare/py-v0.0.2...py-v0.0.3) (2026-12-12)


### Features

* **py:** expand and optimize Rust formula engine to 504 Excel/365 functions, intersection, eta lambdas, and trim-refs ([6244af3](https://github.com/CyrusNuevoDia/supaxlsx/commit/6244af30c9747ffbfd1c01b8690ecefdae1def4d))


### Documentation

* update READMEs for 504-function Excel/365 formula engine parity ([51751da](https://github.com/CyrusNuevoDia/supaxlsx/commit/51751da865bd30370020db7d2f1614a29194058c))

## [0.0.2](https://github.com/CyrusNuevoDia/supaxlsx/compare/py-v0.0.1...py-v0.0.2) (2026-12-12)


### Features

* **py:** expand and optimize Rust formula engine to 316 Excel/365 functions, PikeVM regex, structured tables, and @ intersection ([7cdbe42](https://github.com/CyrusNuevoDia/supaxlsx/commit/7cdbe42d2d94c4509e93e9603fb70163289dc636))


### Documentation

* refresh root, TypeScript, and Python READMEs with benchmark tables ([cbdcecb](https://github.com/CyrusNuevoDia/supaxlsx/commit/cbdcecb47a5141039575cd1c325b54a094434132))

## 0.0.1 (2026-12-12)


### Features

* add SheetJS, ExcelJS, openpyxl, and calamine compat layers and CLI ([9d284fc](https://github.com/CyrusNuevoDia/supaxlsx/commit/9d284fcb5ecae919da12a15fdac23227a797c945))
* **formula:** implement Excel and Excel 365 formula engine across TS and Rust ([99bc0ef](https://github.com/CyrusNuevoDia/supaxlsx/commit/99bc0ef5441a6cc2673a3e2fda2de8682bd0f865))
* **py:** add native Rust OOXML, ZIP64, streaming, and columnar engine ([3db9da3](https://github.com/CyrusNuevoDia/supaxlsx/commit/3db9da3a7dc85fe167cef5eb0ec6aec0c2178e54))


### Bug Fixes

* **py:** pin UV_PYTHON in CI matrix and skip 3.15 frozendict test on older Pythons ([409578f](https://github.com/CyrusNuevoDia/supaxlsx/commit/409578f68cd5a0c920de6cf639218fea6881ed6d))
* **py:** resolve _PyDict_FromItems via dlsym for Python 3.10-3.12 compatibility ([ebb3bbe](https://github.com/CyrusNuevoDia/supaxlsx/commit/ebb3bbe29bf1b21dd14501b9741aa7bc2b5c9ea3))
* remove dist import race in TS benchmarks and relax CI test budgets ([6c1e28c](https://github.com/CyrusNuevoDia/supaxlsx/commit/6c1e28cfc4b840bee4f44677c464a898d5e12246))


### Performance Improvements

* add speed, peak RSS, Chrome, and Pyodide benchmark suites and charts ([3e46ff5](https://github.com/CyrusNuevoDia/supaxlsx/commit/3e46ff52924a18e2eafc397374846620241bb004))


### Documentation

* add root, TypeScript, and Python READMEs ([c585ce1](https://github.com/CyrusNuevoDia/supaxlsx/commit/c585ce19971873956f4fad7a0f4d9293189c73e3))
