import { test } from "node:test";
import assert from "node:assert/strict";
import { detectMood } from "./emotion.service";

test("detectMood: возвращает neutral для обычных сообщений", () => {
  assert.equal(detectMood("привет, как дела?"), "neutral");
  assert.equal(detectMood("который час"), "neutral");
  assert.equal(detectMood(""), "neutral");
});

test("detectMood: распознаёт грусть", () => {
  assert.equal(detectMood("мне так грустно и тоскливо сегодня"), "sad");
  assert.equal(detectMood("расстроился из-за всего этого 😢"), "sad");
});

test("detectMood: распознаёт злость", () => {
  assert.equal(detectMood("меня это бесит, ты достал уже"), "angry");
});

test("detectMood: распознаёт усталость", () => {
  assert.equal(detectMood("устал вообще без сил сегодня"), "tired");
});

test("detectMood: распознаёт тревогу", () => {
  assert.equal(detectMood("переживаю, боюсь что не получится, паникую"), "anxious");
});

test("detectMood: распознаёт радость", () => {
  assert.equal(detectMood("я так рада, сегодня отличный день 😄"), "happy");
});

test("detectMood: распознаёт флирт", () => {
  assert.equal(detectMood("скучаю по тебе, ты такая красотка 😘"), "flirty");
});

test("detectMood: одиночное слабое совпадение не проходит порог", () => {
  // "занят" из другого домена — не должно случайно триггерить какой-то mood
  assert.equal(detectMood("я сегодня очень занят на работе"), "neutral");
});

test("detectMood: 'скучаю по тебе' — это флирт, а не грусть", () => {
  assert.equal(detectMood("скучаю по тебе"), "flirty");
});
