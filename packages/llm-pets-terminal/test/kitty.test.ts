import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  KittyBackend,
  deletePlacements,
  drawSequence,
  eraseSequence,
  freeImages,
  placeFrame,
  transmitFrame
} from "../src/backends/kitty.js";
import { PetSpriteSheet } from "../src/sprites.js";
import { clearSequence } from "../src/terminal.js";
import { buildPet } from "./helpers.js";

vi.mock("../src/posix.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/posix.js")>()),
  terminalSize: () => ({ columns: 80, rows: 24 })
}));

const PNG = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n"), Buffer.alloc(32, 0x78)]);

describe("kitty protocol", () => {
  it("suppresses replies on every command", () => {
    const commands = [
      placeFrame(1),
      deletePlacements(),
      freeImages(),
      transmitFrame(1, Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n"), Buffer.alloc(32, 0x78)]))
    ];
    for (const command of commands) {
      expect(command.includes(Buffer.from("q=2"))).toBe(true);
      expect(command.subarray(0, 3).equals(Buffer.from("\x1b_G"))).toBe(true);
      expect(command.subarray(-2).equals(Buffer.from("\x1b\\"))).toBe(true);
    }
  });

  it("chunks large frames", () => {
    const payload = transmitFrame(
      7,
      Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n"), Buffer.alloc(12000, 0x79)])
    );
    expect(payload.toString().split("\x1b_G").length - 1).toBeGreaterThan(1);
    expect(payload.includes(Buffer.from("m=1"))).toBe(true);
    expect(payload.includes(Buffer.from("m=0"))).toBe(true);
    expect(payload.includes(Buffer.from("i=7"))).toBe(true);
  });
});

describe("kitty overlay", () => {
  it("does not erase terminal cells when placing a frame", () => {
    const sequence = drawSequence(10, 20, 7100, PNG);
    expect(sequence.includes(clearSequence(10, 20, 5, 9))).toBe(false);
    expect(sequence.includes(Buffer.from("\x1b[0m"))).toBe(false);
    expect(sequence.toString()).not.toMatch(/\x1b\[\d*X/);
    expect(sequence.includes(deletePlacements())).toBe(true);
    expect(sequence.includes(placeFrame(7100))).toBe(true);
    expect(sequence.includes(Buffer.from("\x1b[10;20H"))).toBe(true);
  });

  it("does not erase terminal cells when removing the pet", () => {
    const sequence = eraseSequence();
    expect(sequence.includes(Buffer.from("\x1b[0m"))).toBe(false);
    expect(sequence.toString().includes("X")).toBe(false);
    expect(sequence.includes(freeImages())).toBe(true);
  });

  it("resends the frame on every draw because a screen clear can drop it", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "llm-pets-kitty-"));
    const output = path.join(directory, "tty");
    const fd = openSync(output, "w");
    try {
      const sheet = await PetSpriteSheet.load(await buildPet(path.join(directory, "pet"), { id: "test" }));
      const backend = new KittyBackend(sheet, fd, path.join(directory, "cache"), 75);
      await backend.draw("idle", 0);
      await backend.draw("idle", 0);
      const draws = readFileSync(output, "latin1").split("\x1b[?2026h").slice(1);
      expect(draws).toHaveLength(2);
      for (const draw of draws) {
        const transmit = draw.indexOf("a=t");
        const remove = draw.indexOf("a=d,d=a");
        expect(transmit).toBeGreaterThanOrEqual(0);
        // Konsole can paint between the delete and the placement, so the
        // bulky transmission must come before both.
        expect(remove).toBeGreaterThan(transmit);
        expect(draw.indexOf("a=p")).toBeGreaterThan(remove);
        expect(draw.endsWith("\x1b[?2026l")).toBe(true);
      }
    } finally {
      closeSync(fd);
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
