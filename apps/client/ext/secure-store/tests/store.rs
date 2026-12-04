#[test]
fn nsh_exports_an_async_secure_store() {
    use nsh_core::element::FunctionKind;

    let registry = bosun_client_native::registry();
    assert_eq!(registry.specifier(), Some("bosun/native"));
    let modules = registry.module_specs();
    let module = modules
        .iter()
        .find(|module| module.name == "secureStore")
        .unwrap();
    let mut names: Vec<_> = module
        .functions
        .iter()
        .map(|function| {
            assert_eq!(function.call.kind(), FunctionKind::Async);
            function.name
        })
        .collect();
    names.sort_unstable();
    assert_eq!(names, ["backend", "delete", "get", "set"]);
    let backend = module
        .functions
        .iter()
        .find(|function| function.name == "backend")
        .unwrap();
    assert_eq!(backend.returns.as_deref(), Some("string"));
    assert!(backend.params.is_empty());
    let get = module
        .functions
        .iter()
        .find(|function| function.name == "get")
        .unwrap();
    let set = module
        .functions
        .iter()
        .find(|function| function.name == "set")
        .unwrap();
    assert_eq!(get.returns.as_deref(), Some("string | null"));
    assert_eq!(get.params, [("key", "string".to_owned(), false)]);
    assert_eq!(
        set.params,
        [
            ("key", "string".to_owned(), false),
            ("value", "string".to_owned(), false),
        ]
    );
}
