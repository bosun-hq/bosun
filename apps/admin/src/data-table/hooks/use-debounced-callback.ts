import * as React from "react";

import { useCallbackRef } from "./use-callback-ref";

export type DebouncedCallback<T extends (...args: never[]) => unknown> = ((
	...args: Parameters<T>
) => void) & {
	cancel: () => void;
};

export function useDebouncedCallback<T extends (...args: never[]) => unknown>(
	callback: T,
	delay: number,
): DebouncedCallback<T> {
	const handleCallback = useCallbackRef(callback);
	const debounceTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
		null,
	);
	const cancel = React.useCallback(() => {
		if (debounceTimerRef.current !== null) {
			clearTimeout(debounceTimerRef.current);
			debounceTimerRef.current = null;
		}
	}, []);
	React.useEffect(() => cancel, [cancel]);

	return React.useMemo(() => {
		const debounced = ((...args: Parameters<T>) => {
			cancel();
			debounceTimerRef.current = setTimeout(() => {
				debounceTimerRef.current = null;
				handleCallback(...args);
			}, delay);
		}) as DebouncedCallback<T>;
		debounced.cancel = cancel;
		return debounced;
	}, [cancel, handleCallback, delay]);
}
