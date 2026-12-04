import { effect, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { SearchHit } from "../data/types";
import type { Store } from "../store";
import { threadDisplayTitle } from "../data/threadTitle";
import { Icon, IconButton, ink } from "./kit";

const RESULT_LIMIT = 50;

export function useMessageSearch(store: Store, query: () => string, scope: () => string | null, includeArchived?: () => boolean) {
  const hits = signal<SearchHit[]>([]);
  const pending = signal(false);
  const error = signal(false);
  const limited = signal(false);
  effect(() => {
    const term = query().trim();
    const thread = scope();
    const archived = includeArchived?.() ?? false;
    hits.set([]);
    limited.set(false);
    error.set(false);
    pending.set(!!term);
    if (!term) return;
    let current = true;
    const timer = setTimeout(() => {
      void store.source.searchMessages(term, thread, RESULT_LIMIT + 1, archived).then((results) => {
        if (!current) return;
        hits.set(results.slice(0, RESULT_LIMIT));
        limited.set(results.length > RESULT_LIMIT);
      }, () => {
        if (current) error.set(true);
      }).finally(() => {
        if (current) pending.set(false);
      });
    }, 100);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  });
  return { hits, limited, pending, error };
}

export function SearchResults(props: {
  store: Store;
  search: ReturnType<typeof useMessageSearch>;
  global?: boolean;
  onPick: (hit: SearchHit) => void;
}) {
  const results = props.search;
  return (
    <View class="gap-0.5">
      <If when={results.pending() || results.error() || results.hits().length === 0 || results.limited()}>
        <Text class="px-2 py-1 text-xs text-description">
          {results.pending() ? "正在搜索…" : results.error() ? "无法搜索消息，请重试。" : results.limited() ? "前 50 条消息 · 缩小搜索范围可查看更多" : "没有匹配的消息"}
        </Text>
      </If>
      <Each of={results.hits()} key={(hit) => JSON.stringify([hit.threadId, hit.itemId])}>
        {(hit) => (
          <View
            role="button"
            testID={`match:${hit().threadId}:${hit().itemId}`}
            onPress={() => props.onPick(hit())}
            class="min-w-0 gap-0.5 rounded-lg px-2 py-1.5 hover:bg-fill-weak active:bg-fill"
          >
            <If when={props.global}>
              <Text class="truncate text-xs text-description">
                {threadDisplayTitle({ title: props.store.threads().find((thread) => thread.id === hit().threadId)?.title, id: hit().threadId })}
              </Text>
            </If>
            <Text class="truncate text-[13px] text-body">{hit().snippet}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

export function ThreadFind(props: { store: Store }) {
  const s = props.store;
  const query = signal("");
  const search = useMessageSearch(s, query, s.selectedId);
  const move = (direction: -1 | 1) => {
    const results = search.hits();
    const index = results.findIndex((result) => result.itemId === s.match()?.itemId);
    const next = results[index < 0 ? (direction === 1 ? 0 : results.length - 1) : (index + direction + results.length) % results.length];
    if (next) void s.revealMatch(next);
  };
  return (
    <View class="gap-1.5 border-b border-hairline px-4 py-2">
      <View class="h-8 flex-row items-center gap-2">
        <View class="shrink-0"><Icon name="search" size={14} color={ink.helper} /></View>
        <Input testID="thread-find" accessibilityLabel="在线程中查找" placeholder="在线程中查找"
          class="min-w-0 flex-1 text-sm text-body" autoFocus autoCorrect={false}
          value={query()} onChange={({ value }) => query.set(value)} onSubmit={() => move(1)} />
        <View class="shrink-0"><IconButton icon="chevronLeft" label="上一条匹配" onPress={() => move(-1)} /></View>
        <View class="shrink-0"><IconButton icon="chevronRight" label="下一条匹配" onPress={() => move(1)} /></View>
        <View class="shrink-0"><IconButton icon="x" label="关闭查找" onPress={() => s.findOpen.set(false)} /></View>
      </View>
      <If when={query().trim()}>
        <Scroll class="max-h-32">
          <SearchResults store={s} search={search} onPick={(hit) => void s.revealMatch(hit)} />
        </Scroll>
      </If>
    </View>
  );
}
