import { expect, test } from "bun:test";
import { InProcessWire } from "./wire.ts";

test("two writers and a client remain independent on the same relay", () => {
  const wire = new InProcessWire();
  const from: string[] = [];
  const first = wire.connect("writer-a", () => {});
  const second = wire.connect("writer-b", () => {});
  const client = wire.connect("client", () => {});
  wire.connect("relay", (_text, sender) => from.push(sender));

  expect(first.send("relay", '{"t":"rec"}')).toBe(true);
  expect(second.send("relay", '{"t":"rec"}')).toBe(true);
  expect(client.send("relay", '{"t":"sub"}')).toBe(true);
  expect(wire.deliverNext()).toBe(true);
  expect(wire.deliverNext()).toBe(true);
  expect(wire.deliverNext()).toBe(true);
  expect(wire.deliverNext()).toBe(false);
  expect(from).toEqual(["writer-a", "writer-b", "client"]);
});

test("reconnect discards in-flight text from the old connection", () => {
  const wire = new InProcessWire();
  const received: string[] = [];
  const relay = wire.connect("relay", () => {});
  const before = wire.connect("client", text => received.push(text));
  expect(relay.send("client", "old")).toBe(true);
  before.close();
  expect(relay.send("client", "offline")).toBe(false);
  const after = wire.connect("client", text => received.push(text));
  before.close();

  expect(relay.send("client", "catch-up")).toBe(true);
  expect(wire.deliverNext()).toBe(true);
  expect(wire.deliverNext()).toBe(true);
  expect(received).toEqual(["catch-up"]);
  after.close();
});

test("tests can drop or rewrite one frame before delivery", () => {
  const wire = new InProcessWire();
  const received: string[] = [];
  const relay = wire.connect("relay", () => {});
  wire.connect("client", text => received.push(text));

  relay.send("client", "drop");
  relay.send("client", "legitimate");
  wire.deliverNext(() => null);
  wire.deliverNext(frame => {
    expect(frame.from).toBe("relay");
    expect(frame.to).toBe("client");
    return "tampered";
  });
  expect(received).toEqual(["tampered"]);
});
