#[test]
fn exports_only_async_store_operations() {
    use nsh_core::element::FunctionKind;

    let registry = bosun_local_store::registry();
    assert_eq!(registry.specifier(), Some("bosun/local-store"));
    let modules = registry.module_specs();
    assert_eq!(modules.len(), 1);
    assert_eq!(modules[0].name, "localStore");
    let mut names: Vec<_> = modules[0]
        .functions
        .iter()
        .map(|function| {
            assert_eq!(function.call.kind(), FunctionKind::Async);
            function.name
        })
        .collect();
    names.sort_unstable();
    assert_eq!(
        names,
        [
            "acceptFrame",
            "acknowledge",
            "applyProjection",
            "attachment",
            "backupAndReset",
            "bindAccount",
            "commitThreadDeletions",
            "deleteArtifactStorage",
            "directory",
            "enqueue",
            "getArtifactStorage",
            "getSetting",
            "getThread",
            "listThreads",
            "pendingCommands",
            "purgeAccount",
            "refreshProjection",
            "resetUnreadable",
            "search",
            "searchThread",
            "setArtifactStorage",
            "setAttachmentCache",
            "setSetting",
            "threadDeletionState",
            "threadState",
            "timeline",
            "timelineAfter",
            "timelineAround",
        ]
    );
}
