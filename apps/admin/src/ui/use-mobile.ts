import * as React from "react";

const MOBILE_BREAKPOINT = 768;

// One shared media query: this hook runs in every table cell that can overflow,
// so a listener plus an extra render per caller adds up.
let mobileQuery: MediaQueryList | undefined;

function getMobileQuery() {
	mobileQuery ??= window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
	return mobileQuery;
}

function subscribe(onChange: () => void) {
	const query = getMobileQuery();
	query.addEventListener("change", onChange);
	return () => query.removeEventListener("change", onChange);
}

export function useIsMobile() {
	return React.useSyncExternalStore(
		subscribe,
		() => getMobileQuery().matches,
		() => false,
	);
}
