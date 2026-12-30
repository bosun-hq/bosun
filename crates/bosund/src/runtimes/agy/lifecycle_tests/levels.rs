//! The levels of each model. The CLI lists only those of the model that is current.

use super::*;
use crate::protocol::ModelEffort::{self, High, Low, Medium, Xhigh};
use crate::runtimes::catalog::{probe_agy_catalog, AgyCatalogProbe};
use crate::store::UsageStore;

/// Answers like agy 1.6.6: `neon` has four levels, `carbon` three and `conductor` none.
const MODELS: &str = r#"
now() { cat "$(dirname "$0")/model" 2>/dev/null || echo neon; }
options() {
  case "$(now)" in
    neon) levels='low medium high xhigh' ;;
    carbon) levels='low medium high' ;;
    *) levels='' ;;
  esac
  list=''; for level in $levels; do list="$list,{\"value\":\"$level\",\"name\":\"$level\"}"; done
  thought=''
  [ -z "$list" ] || thought=",{\"id\":\"thought_level\",\"category\":\"thought_level\",\"type\":\"select\",\"currentValue\":\"high\",\"options\":[${list#,}]}"
  echo "[{\"id\":\"model\",\"category\":\"model\",\"type\":\"select\",\"currentValue\":\"$(now)\",\"options\":[{\"value\":\"neon\",\"name\":\"Neon\"},{\"value\":\"carbon\",\"name\":\"Carbon\"},{\"value\":\"conductor\",\"name\":\"Conductor\"}]}$thought]"
}
"#;

const OPEN: &str = r#"*'"method":"session/new"'*) reply "{\"sessionId\":\"s1\",\"modes\":{\"currentModeId\":\"default\",\"availableModes\":[]},\"configOptions\":$(options)}" ;;"#;
const SET: &str = r#"*'"configId":"model"'*) log "$line"; say "$line" | sed 's/.*"value":"\([^"]*\)".*/\1/' > "$(dirname "$0")/model"; reply "{\"configOptions\":$(options)}" ;;
*'"configId":"thought_level"'*) log "$line"; reply "{\"configOptions\":$(options)}" ;;"#;

fn fixture(before: &str) -> Fixture {
    let f = Fixture::new(&format!("{OPEN}\n{before}\n{SET}"));
    f.edit_stub("mode=default\n", &format!("{MODELS}mode=default\n"));
    f
}

async fn probe(f: &Fixture) -> AgyCatalogProbe {
    probe_agy_catalog(&f.config.binary_override.clone().unwrap(), 8).await
}

fn levels(found: &AgyCatalogProbe) -> Vec<(&str, Option<Vec<ModelEffort>>, bool)> {
    let models = found.models.as_ref().unwrap();
    models.iter().map(|m| (m.id.as_str(), m.efforts.clone(), m.no_efforts == Some(true))).collect()
}

#[tokio::test]
async fn each_model_gets_its_own_levels() {
    let f = fixture("");
    let found = probe(&f).await;
    assert_eq!(
        levels(&found),
        [
            ("neon", Some(vec![Low, Medium, High, Xhigh]), false),
            ("carbon", Some(vec![Low, Medium, High]), false),
            ("conductor", None, true),
        ]
    );
    let models = found.models.unwrap();
    assert_eq!((models[0].default, models[0].default_effort), (Some(true), Some(High)));
    // What is set after a switch can come from the model before.
    assert_eq!((models[1].default, models[1].default_effort), (None, None));
    // It ends as it began, and no prompt was sent.
    let last: Vec<_> = f.lines().iter().rev().take(2).map(|line| line["params"]["value"].clone()).collect();
    assert_eq!(last, ["high", "neon"]);
    assert!(!f.log().contains("session/prompt"));
}

#[tokio::test]
async fn a_model_that_does_not_answer_or_is_not_switched_to_stays_unread() {
    let refused = r#"*'"configId":"model"'*'"value":"carbon"'*) fail '{"code":-32603,"message":"busy"}' ;;"#;
    let ignored = r#"*'"configId":"model"'*'"value":"carbon"'*) reply "{\"configOptions\":$(options)}" ;;"#;
    for case in [refused, ignored] {
        let found = probe(&fixture(case)).await;
        assert!(found.logged_in);
        assert_eq!(levels(&found)[1..], [("carbon", None, false), ("conductor", None, true)], "{case}");
    }
}

#[tokio::test]
async fn known_levels_outlast_a_probe_that_could_not_read_them() {
    let store = UsageStore::open_in_memory().unwrap();
    let save = |found: &AgyCatalogProbe, version: &str| {
        store.save_models_keeping_levels(RuntimeId::Agy, version, found.models.as_ref().unwrap()).unwrap();
        store.load_models(RuntimeId::Agy, Some(version)).unwrap().unwrap()
    };
    let full = probe(&fixture("")).await;
    let partial = probe(&fixture(r#"*'"configId":"model"'*) fail '{"code":-32603,"message":"busy"}' ;;"#)).await;
    save(&full, "1.6.6");
    assert_eq!(save(&partial, "1.6.6"), full.models.clone().unwrap());
    // Another version and another account can have others.
    assert_eq!(save(&partial, "1.6.7")[1].efforts, None);
    save(&full, "1.6.7");
    store.forget_model_levels(RuntimeId::Agy, "1.6.7");
    assert!(store.load_models(RuntimeId::Agy, None).unwrap().unwrap().iter().all(|m| m.efforts.is_none() && m.no_efforts.is_none()));
}

#[tokio::test]
async fn a_running_session_tells_the_levels_of_the_model_it_switches_to() {
    let store = Arc::new(UsageStore::open_in_memory().unwrap());
    let partial = probe(&fixture(r#"*'"configId":"model"'*) fail '{"code":-32603,"message":"busy"}' ;;"#)).await;
    store.save_models(RuntimeId::Agy, "1.5.25", partial.models.as_ref().unwrap()).unwrap();
    let f = fixture("");
    let notes = Arc::clone(&store);
    f.adapter.set_level_notes(Arc::new(move |version, model, levels| {
        notes.note_model_levels(RuntimeId::Agy, version, model, levels);
    }));
    let config = RuntimeSessionConfig { model: Some("carbon".into()), ..f.config.clone() };
    f.adapter.start_or_resume(config).await.unwrap();
    let models = store.load_models(RuntimeId::Agy, Some("1.5.25")).unwrap().unwrap();
    assert_eq!(models[1].efforts, Some(vec![Low, Medium, High]));
    assert_eq!((models[1].default, models[1].default_effort), (None, None), "what a session has set is no default");
    assert_eq!(models[0].default, Some(true));
}
