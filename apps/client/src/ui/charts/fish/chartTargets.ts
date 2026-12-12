import { createAnimatedValue, reduceMotion, type AnimatedValue } from "nsh";
import { animateTo } from "../../motion";

/** Canvas coordinates persist by visual slot. New readings start at their actual
 * value and absent marks leave the map at the end of each draw. */
export function chartTargets() {
  type Coordinate = { node: AnimatedValue; target: number };
  let previous = new Map<string, Coordinate>();
  return (duration: number) => {
    const last = previous;
    const current = new Map<string, Coordinate>();
    previous = current;
    const reduced = reduceMotion();
    return (key: string, target: number) => {
      const point = last.get(key) ?? { node: createAnimatedValue(target), target };
      current.set(key, point);
      if (reduced) point.node.set(target);
      else if (point.target !== target) void animateTo(point.node, target, duration);
      point.target = target;
      return point.node;
    };
  };
}
