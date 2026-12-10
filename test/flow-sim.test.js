// 本物の background.js と keywatch.js を偽の Brave の上で動かし、キー操作の結果を確かめる（test/sim/harness.js）。
// 「素早く押したら一覧を出さずに直前のタブへ」「押したままなら 0.8 秒で一覧」が、
// 押す時間・キーの届く遅れ・SW の寝起き・連打・フォーカスの場所によって崩れないかを総当たりで見る。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSim } from './sim/harness.js';

const A = 'https://a.example/';
const B = 'https://b.example/';
const C = 'https://c.example/';
const NEWTAB = 'brave://newtab/';
const PAGES = [{ url: A }, { url: B }, { url: C }];

// この試験の多くは遅延 800ms（以前の既定値）で、判断の筋道そのものを見る。既定の 100ms は下の「既定の遅延 100ms」で見る
async function withSim(opts, fn) {
  const sim = await createSim({ tabs: PAGES, settings: { showDelayMs: 800 }, ...opts });
  try {
    await fn(sim);
  } catch (e) {
    await sim.flushLog();
    e.message += `\n条件: ${JSON.stringify(opts)}\n${sim.explain()}`;
    throw e;
  } finally {
    sim.dispose();
  }
}

/** 遅れの組み合わせ（速い Mac・重いページ・ショートカットの通知が遅い・両方） */
const TIMINGS = [
  { name: '標準', keyLatency: 2, cmdLatency: 6 },
  { name: 'ページが重い', keyLatency: 40, cmdLatency: 6 },
  { name: 'ショートカットの通知が遅い', keyLatency: 2, cmdLatency: 90 },
  { name: '両方遅い', keyLatency: 35, cmdLatency: 70, msgLatency: 8 },
];

// --- 1 回だけ素早く押す ----------------------------------------------------

for (const timing of TIMINGS) {
  for (const asleep of [false, true]) {
    test(`素早く 1 回: 押す時間を変えても一覧は出ず、直前のタブへ（${timing.name}${asleep ? '・SW が寝ている' : ''}）`, async () => {
      for (const hold of [12, 20, 35, 60, 120, 250, 500, 650]) {
        for (const altFirst of [false, true]) {
          await withSim({ ...timing, hold, altFirst, asleep }, async (sim) => {
            if (asleep) sim.sleepSw();
            const qAt = Math.min(15, Math.floor(hold / 4));
            if (altFirst) {
              // ⌥ を先に離し、Q を後から離す
              await sim.keys('+Alt', qAt, '+q', hold - qAt, '-Alt', 10, '-q');
            } else {
              await sim.tap({ hold, qAt, qHold: Math.min(25, Math.floor(hold / 3)) });
            }
            await sim.run(1500);
            assert.deepEqual(sim.uiShows, [], `${hold}ms 押しただけで一覧が出た`);
            assert.equal(sim.activeTabId(), 2);
          });
        }
      }
    });
  }
}

// --- 押したまま ------------------------------------------------------------

for (const timing of TIMINGS) {
  test(`押したまま: 0.8 秒で一覧が 1 回だけ出て、離すと直前のタブで確定（${timing.name}）`, async () => {
    for (const hold of [1000, 1600]) {
      await withSim({ ...timing, hold }, async (sim) => {
        await sim.tap({ hold });
        await sim.run(1000);
        assert.equal(sim.uiShows.length, 1);
        const t = sim.uiShows[0].t;
        assert.ok(t >= 800 && t < 800 + 200 + timing.cmdLatency, `一覧が出た時刻 ${t}ms`);
        assert.equal(sim.ui, null, '離したのに一覧が残っている');
        assert.equal(sim.activeTabId(), 2);
      });
    }
  });
}

test('一覧を出す直前〜読み込み中に離しても、一覧が残らずに確定する', async () => {
  for (let hold = 760; hold <= 960; hold += 8) {
    await withSim({ hold }, async (sim) => {
      await sim.tap({ hold });
      await sim.run(1200);
      assert.equal(sim.ui, null, `${hold}ms で離したら一覧が残った`);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

test('押したまま Q をもう 1 回 → 待たずに一覧を出し、選択は 1 つ先（3 番目のタブ）', async () => {
  for (const timing of TIMINGS) {
    await withSim({ ...timing }, async (sim) => {
      await sim.keys('+Alt', 15, '+q', 30, '-q', 80, '+q', 30, '-q');
      await sim.run(350);
      assert.equal(sim.uiShows.length, 1);
      // 1 回目のショートカットから 0.8 秒待つと 800 + 通知の遅れ以降になる。それより十分前に出ていること
      assert.ok(sim.uiShows[0].t < 600, `一覧が出た時刻 ${sim.uiShows[0].t}ms（0.8 秒を待っている）`);
      sim.up('Alt');
      await sim.run(800);
      assert.equal(sim.ui, null);
      assert.equal(sim.activeTabId(), 3);
    });
  }
});

test('押したまま Tab → 待たずに一覧を出して 1 つ進め、離すと 3 番目のタブ', async () => {
  await withSim({}, async (sim) => {
    await sim.keys('+Alt', 15, '+q', 30, '-q', 100, '+Tab', 20, '-Tab');
    await sim.run(150);
    assert.equal(sim.uiShows.length, 1);
    sim.up('Alt');
    await sim.run(800);
    assert.equal(sim.activeTabId(), 3);
  });
});

test('一覧が出てから Esc → 切り替えずに閉じる', async () => {
  await withSim({}, async (sim) => {
    await sim.keys('+Alt', 15, '+q', 30, '-q', 1000, '+Escape', 20, '-Escape', 50, '-Alt');
    await sim.run(600);
    assert.equal(sim.uiShows.length, 1);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 1);
  });
});

// --- 連打 -----------------------------------------------------------------

for (const timing of TIMINGS) {
  test(`連打: 10 回素早く押しても一覧は一度も出ず、2 つのタブを行き来する（${timing.name}）`, async () => {
    // period = 押し始めの間隔、hold = ⌥ を押している時間（離してから次に押すまで 40ms 以上）
    for (const [period, hold] of [
      [90, 45],
      [130, 60],
      [200, 70],
      [350, 120],
    ]) {
      for (const asleep of [false, true]) {
        // 既知の限界: SW の起動待ちに、押下の間隔より遅いショートカットの通知と、1 秒に 11 回の連打が重なると、
        // 届いた通知の数より押下が多く、最後の押下がまだ押されている。前の押下が ⌥Q だったのか ⌥ だけだったのかを
        // 時刻からは決められない（人の手では起きない速さなので外す）
        if (asleep && period <= timing.cmdLatency) continue;
        await withSim({ ...timing, period, hold, asleep }, async (sim) => {
          if (asleep) sim.sleepSw();
          for (let i = 0; i < 10; i++) {
            await sim.tap({ hold, qAt: 10, qHold: Math.min(25, hold - 15) });
            await sim.run(period - hold);
          }
          await sim.run(1500);
          assert.deepEqual(sim.uiShows, [], '連打の途中で一覧が出た');
          assert.equal(sim.activeTabId(), 1, '偶数回なら元のタブに戻るはず');
        });
      }
    }
  });
}

test('連打のあと押したまま待つと、0.8 秒後に一覧が出る', async () => {
  await withSim({}, async (sim) => {
    for (let i = 0; i < 5; i++) {
      await sim.tap({ hold: 50, qAt: 10, qHold: 20 });
      await sim.run(60);
    }
    await sim.tap({ hold: 1200 });
    await sim.run(1000);
    assert.equal(sim.uiShows.length, 1);
    assert.equal(sim.ui, null);
  });
});

// --- キーが見えない場所 ------------------------------------------------------

test('ブラウザ内部のページ: 素早く押しても押したままでも、一覧を出さずに直前のタブへ', async () => {
  for (const hold of [40, 300, 1500]) {
    await withSim({ tabs: [{ url: NEWTAB }, { url: B }, { url: C }], hold }, async (sim) => {
      await sim.tap({ hold });
      await sim.run(1500);
      assert.deepEqual(sim.uiShows, []);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

test('内部ページと普通のページを連打で行き来しても、一覧は出ない', async () => {
  await withSim({ tabs: [{ url: A }, { url: NEWTAB }, { url: C }] }, async (sim) => {
    for (let i = 0; i < 6; i++) {
      await sim.tap({ hold: 60, qAt: 10, qHold: 20 });
      await sim.run(150);
      assert.equal(sim.activeTabId(), i % 2 === 0 ? 2 : 1, `${i + 1} 回目`);
    }
    await sim.run(1500);
    assert.deepEqual(sim.uiShows, []);
  });
});

test('内部ページから切り替えた先で、押したまま Q をもう 1 回 → 先のページで遅延して一覧', async () => {
  await withSim({ tabs: [{ url: NEWTAB }, { url: B }, { url: C }] }, async (sim) => {
    await sim.keys('+Alt', 15, '+q', 30, '-q', 200);
    assert.equal(sim.activeTabId(), 2);
    await sim.keys('+q', 30, '-q', 1000);
    assert.equal(sim.uiShows.length, 1);
    sim.up('Alt');
    await sim.run(600);
    assert.equal(sim.ui, null);
  });
});

test('アドレスバーにフォーカスがあるとき: 一覧を出さずに直前のタブへ', async () => {
  for (const hold of [40, 1500]) {
    await withSim({ tabs: [{ url: A, focus: 'omnibox' }, { url: B }, { url: C }], hold }, async (sim) => {
      await sim.tap({ hold });
      await sim.run(1500);
      assert.deepEqual(sim.uiShows, []);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

test('ページ内の iframe（埋め込み動画など）にフォーカスがあっても、素早く押せば一覧なし・押したままなら一覧', async () => {
  for (const [hold, shows] of [
    [50, 0],
    [1200, 1],
  ]) {
    await withSim({ tabs: [{ url: A, iframes: 1 }, { url: B }, { url: C }], hold }, async (sim) => {
      const tab = sim.tabs.get(1);
      tab.frames[0].focused = false;
      tab.frames[1].focused = true;
      await sim.tap({ hold });
      await sim.run(1500);
      assert.equal(sim.uiShows.length, shows);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

// --- 取りこぼし・寝起き ---------------------------------------------------------

test('「離した」の知らせが届かなくても、一覧を出す直前に確かめ直して一覧を出さない', async () => {
  for (const hold of [80, 300, 600]) {
    await withSim({ hold }, async (sim) => {
      sim.dropMessages = (msg) => msg.type === 'kw:release';
      await sim.tap({ hold });
      await sim.run(1500);
      assert.deepEqual(sim.uiShows, []);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

test('知らせが届かなくても、押したままなら一覧は出る（確かめ直しで消してしまわない）', async () => {
  await withSim({}, async (sim) => {
    sim.dropMessages = (msg) => msg.type === 'kw:release';
    await sim.keys('+Alt', 15, '+q', 30, '-q', 1200);
    assert.equal(sim.uiShows.length, 1);
  });
});

test('SW が寝ていて起きるのが遅くても（0.3 秒）、素早く押せば一覧なし', async () => {
  for (const hold of [30, 80, 200]) {
    await withSim({ wakeMs: 300, hold }, async (sim) => {
      sim.sleepSw();
      await sim.tap({ hold });
      await sim.run(2000);
      assert.deepEqual(sim.uiShows, []);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

// --- Ctrl（Karabiner で Ctrl+Tab → ⌃Q に付け替えたとき） -------------------------------

test('⌃Q（Ctrl+Tab の付け替え）でも同じ: 素早く押せば一覧なし、押したままなら一覧', async () => {
  for (const [hold, shows] of [
    [40, 0],
    [120, 0],
    [1200, 1],
  ]) {
    await withSim({ hold }, async (sim) => {
      await sim.tap({ mod: 'Control', hold });
      await sim.run(1500);
      assert.equal(sim.uiShows.length, shows);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

test('SW が寝ているとき、直前に ⌥ だけ押していても（記号の入力など）、押したままなら一覧が出る', async () => {
  for (const gap of [100, 400, 1000]) {
    await withSim({ gap }, async (sim) => {
      sim.sleepSw();
      await sim.keys('+Alt', 40, '-Alt', gap, '+Alt', 15, '+q', 30, '-q', 1300);
      assert.equal(sim.uiShows.length, 1, '押したままなのに一覧が出なかった');
      sim.up('Alt');
      await sim.run(600);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

test('SW の起動待ちの間に 3 回素早く押す → 一覧は出ず、奇数回なので隣のタブ', async () => {
  for (const wakeMs of [150, 300]) {
    await withSim({ wakeMs }, async (sim) => {
      sim.sleepSw();
      for (let i = 0; i < 3; i++) {
        await sim.tap({ hold: 40, qAt: 10, qHold: 15 });
        await sim.run(45);
      }
      await sim.run(1500);
      assert.deepEqual(sim.uiShows, []);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

// --- 境界・逆方向・設定 -----------------------------------------------------------

test('0.8 秒の境目を 1ms 刻みで: どこで離しても、一覧が残らず直前のタブに着く', async () => {
  for (let hold = 790; hold <= 900; hold += 1) {
    await withSim({ hold }, async (sim) => {
      await sim.tap({ hold });
      await sim.run(1000);
      assert.equal(sim.ui, null, `${hold}ms`);
      assert.equal(sim.activeTabId(), 2, `${hold}ms`);
      assert.ok(sim.uiShows.length <= 1);
    });
  }
});

test('⌥⇧Q（逆方向）を素早く 1 回 → 一覧なしで一番古いタブへ', async () => {
  await withSim({}, async (sim) => {
    await sim.keys('+Alt', 5, '+Shift', 10, '+q', 25, '-q', 10, '-Shift', 10, '-Alt');
    await sim.run(1500);
    assert.deepEqual(sim.uiShows, []);
    assert.equal(sim.activeTabId(), 3);
  });
});

test('設定: 遅延 0 なら押した瞬間に一覧を出し、離すと直前のタブで確定', async () => {
  await withSim({ settings: { showDelayMs: 0 } }, async (sim) => {
    await sim.tap({ hold: 300 });
    await sim.run(800);
    assert.equal(sim.uiShows.length, 1);
    assert.ok(sim.uiShows[0].t < 100);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 2);
  });
});

test('設定: 離して確定がオフなら、一覧を出して Enter まで待つ', async () => {
  await withSim({ settings: { confirmOnRelease: false } }, async (sim) => {
    await sim.tap({ hold: 60 });
    await sim.run(800);
    assert.equal(sim.uiShows.length, 1);
    assert.notEqual(sim.ui, null, '離しただけで閉じた');
    await sim.keys('+Enter', 20, '-Enter', 400);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 2);
  });
});

test('SW が操作の合間に止まっても（30 秒放置の再現）、次の 1 回は一覧なし', async () => {
  await withSim({}, async (sim) => {
    for (let i = 0; i < 4; i++) {
      sim.sleepSw();
      await sim.tap({ hold: 50, qAt: 10, qHold: 20 });
      await sim.run(1200);
    }
    assert.deepEqual(sim.uiShows, []);
    assert.equal(sim.activeTabId(), 1);
  });
});

// --- 乱数で作る総当たり ------------------------------------------------------------

/** 再現できるよう種から作る乱数（mulberry32） */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('乱数で作った操作 200 通り: 素早く押せば一覧なし・押したままなら一覧 1 回・一覧が残らない・着くタブが回数どおり', async () => {
  const failures = [];
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
    const timing = {
      keyLatency: int(1, 45),
      cmdLatency: int(2, 90),
      msgLatency: int(1, 8),
      wakeMs: int(60, 300),
      uiLoadMs: int(30, 150),
    };
    const actions = Array.from({ length: int(1, 7) }, () =>
      r() < 0.75
        ? { kind: 'tap', hold: int(12, 560), qAt: int(3, 12), gap: int(45, 400), mod: r() < 0.8 ? 'Alt' : 'Control' }
        : { kind: 'hold', hold: int(1050, 1600), qAt: int(5, 20), gap: int(45, 400), mod: 'Alt' },
    );
    const asleep = r() < 0.4;
    try {
      await withSim({ ...timing, seed }, async (sim) => {
        if (asleep) sim.sleepSw();
        let holds = 0;
        for (const a of actions) {
          const qHold = Math.max(1, Math.min(25, a.hold - a.qAt - 1));
          await sim.tap({ mod: a.mod, hold: a.hold, qAt: Math.min(a.qAt, a.hold - 2), qHold });
          if (a.kind === 'hold') holds++;
          await sim.run(a.gap);
          // 押したままの回は、一覧が確定して閉じるまで待ってから次へ（閉じる途中の押下は別の試験で見る）
          if (a.kind === 'hold') await sim.run(400);
        }
        await sim.run(2000);
        assert.equal(sim.ui, null, '一覧が残っている');
        assert.equal(sim.uiShows.length, holds, `一覧の表示回数 ${sim.uiShows.length}（押したままの回は ${holds}）`);
        assert.equal(sim.activeTabId(), actions.length % 2 === 0 ? 1 : 2, '着いたタブが回数と合わない');
      });
    } catch (e) {
      failures.push(`seed=${seed} ${JSON.stringify({ timing, asleep, actions })}\n  ${e.message.split('\n')[0]}`);
      if (failures.length === 1) failures.push(e.message.split('\n').slice(0, 120).join('\n'));
    }
  }
  assert.equal(failures.length, 0, failures.join('\n'));
});

test('押したままの途中で修飾キーが一瞬（40ms 未満）離れたように見えても（Karabiner の付け替え）、押したまま扱い', async () => {
  for (const [mod, blip] of [
    ['Alt', 8],
    ['Control', 20],
  ]) {
    await withSim({ mod, blip }, async (sim) => {
      await sim.keys(`+${mod}`, 15, '+q', 30, '-q', 200, `-${mod}`, blip, `+${mod}`, 1000);
      assert.equal(sim.uiShows.length, 1, '一瞬の離しで切り替わってしまった');
      sim.up(mod);
      await sim.run(600);
      assert.equal(sim.ui, null);
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

// --- 既定の遅延 100ms（AltTab の既定値と同じ）と先読み ----------------------------------------

/** 既定の設定（遅延 100ms）で動かす */
async function withDefault(opts, fn) {
  const sim = await createSim({ tabs: PAGES, ...opts });
  try {
    await fn(sim);
  } catch (e) {
    await sim.flushLog();
    e.message += `\n条件: ${JSON.stringify(opts)}\n${sim.explain()}`;
    throw e;
  } finally {
    sim.dispose();
  }
}

for (const timing of TIMINGS) {
  test(`既定の遅延 100ms: 押したままなら、⌥ を押してから 0.1 秒ほどで一覧が見える（${timing.name}）`, async () => {
    await withDefault({ ...timing }, async (sim) => {
      const qAt = 15;
      await sim.tap({ hold: 600, qAt });
      await sim.run(800);
      assert.equal(sim.uiShows.length, 1);
      // 遅延は ⌥ を押した時刻（0ms）から測る。ショートカットが届くのがそれより遅ければ、届いた瞬間に出す。
      // ⌥ を押した時点で先読みしてあるので、そこから先は確かめ直しと見せる往復だけ
      const t = sim.uiShows[0].t;
      const from = Math.max(100 + timing.keyLatency, qAt + timing.cmdLatency);
      const budget = 4 * (timing.keyLatency + (timing.msgLatency ?? 1)) + 20;
      assert.ok(t >= 100 && t - from <= budget, `一覧が見えた時刻 ${t}ms（${from}ms から ${budget}ms 以内のはず）`);
      assert.equal(sim.ui, null, '離したのに一覧が残っている');
      assert.equal(sim.activeTabId(), 2);
    });
  });
}

test('既定の遅延 100ms: 素早く押せば一覧は出ず、先読みした一覧も残らない', async () => {
  for (const timing of TIMINGS) {
    for (const hold of [12, 30, 60, 90]) {
      await withDefault({ ...timing, hold }, async (sim) => {
        await sim.tap({ hold, qAt: Math.min(10, Math.floor(hold / 3)), qHold: Math.min(20, Math.floor(hold / 3)) });
        await sim.run(1000);
        assert.deepEqual(sim.uiShows, [], `${hold}ms 押しただけで一覧が見えた`);
        assert.equal(sim.ui, null, '先読みした一覧が片付いていない');
        assert.equal(sim.activeTabId(), 2);
      });
    }
  }
});

test('既定の遅延 100ms: 連打 10 回で一覧は出ず、先読みも残らない', async () => {
  for (const [period, hold] of [
    [110, 50],
    [160, 70],
  ]) {
    for (const asleep of [false, true]) {
      await withDefault({ period, hold, asleep }, async (sim) => {
        if (asleep) sim.sleepSw();
        for (let i = 0; i < 10; i++) {
          await sim.tap({ hold, qAt: 8, qHold: 20 });
          await sim.run(period - hold);
        }
        await sim.run(1000);
        assert.deepEqual(sim.uiShows, []);
        assert.equal(sim.ui, null);
        assert.equal(sim.activeTabId(), 1);
      });
    }
  }
});

test('既定の遅延 100ms: 一覧が見えてから Q でもう 1 つ進め、離すと確定（Shift で戻るのは単体テストで見る）', async () => {
  await withDefault({}, async (sim) => {
    await sim.keys('+Alt', 15, '+q', 20, '-q', 250);
    assert.equal(sim.uiShows.length, 1);
    await sim.keys('+q', 20, '-q', 80);
    sim.up('Alt');
    await sim.run(600);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 3);
  });
});

// --- 配達の順番が入れ替わるとき（メッセージや blur が、遅れているキー操作を追い越す） ------------------------

test('順番が入れ替わっても: 連打で一覧が出ない・押したままなら一覧（ページが重い）', async () => {
  for (const [period, hold] of [
    [130, 60],
    [200, 70],
  ]) {
    await withSim({ fifo: false, keyLatency: 40, cmdLatency: 6, period, hold }, async (sim) => {
      for (let i = 0; i < 10; i++) {
        await sim.tap({ hold, qAt: 8, qHold: 20 });
        await sim.run(period - hold);
      }
      await sim.run(1500);
      assert.deepEqual(sim.uiShows, []);
      assert.equal(sim.activeTabId(), 1);
      await sim.tap({ hold: 1200 });
      await sim.run(800);
      assert.equal(sim.uiShows.length, 1);
      assert.equal(sim.ui, null);
    });
  }
});

test('乱数で作った操作 100 通り（順番が入れ替わる・既定の遅延 100ms）: 素早い押下で一覧なし・押したままなら一覧・残らない・回数どおり', async () => {
  const failures = [];
  for (let seed = 1001; seed <= 1100; seed++) {
    const r = rng(seed);
    const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
    const fifo = r() < 0.5;
    const timing = { keyLatency: int(1, 40), cmdLatency: int(2, 40), msgLatency: int(1, 6), wakeMs: int(60, 250), uiLoadMs: int(30, 120), fifo };
    const actions = Array.from({ length: int(1, 7) }, () => {
      const qAt = int(3, 10);
      const mod = r() < 0.5 ? 'Alt' : 'Control';
      const k = r();
      // 素早い押下: 修飾キーを押してから 0.1 秒より前に離す。押したまま: 十分あとまで押す。
      // 後から Q: 修飾キーを先に 0.13〜0.4 秒押しておき、Q を一瞬押す（押した瞬間に一覧が出る）
      if (k < 0.6) return { kind: 'tap', mod, hold: int(12, 85), qAt, gap: int(45, 300) };
      if (k < 0.8) return { kind: 'hold', mod, hold: int(qAt + timing.cmdLatency + 400, 900), qAt, gap: int(45, 300) };
      const lateQ = int(130, 400);
      return { kind: 'late', mod, hold: lateQ + int(300, 500), qAt: lateQ, gap: int(45, 300) };
    });
    const asleep = r() < 0.3;
    try {
      await withDefault({ ...timing, seed }, async (sim) => {
        if (asleep) sim.sleepSw();
        let holds = 0;
        for (const a of actions) {
          await sim.tap({ mod: a.mod, hold: a.hold, qAt: a.qAt, qHold: Math.max(1, Math.min(20, a.hold - a.qAt - 1)) });
          if (a.kind !== 'tap') holds++;
          await sim.run(a.gap);
          if (a.kind !== 'tap') await sim.run(400);
        }
        await sim.run(1500);
        assert.equal(sim.ui, null, '一覧が残っている');
        assert.equal(sim.uiShows.length, holds, `一覧の表示回数 ${sim.uiShows.length}（押したままの回は ${holds}）`);
        assert.equal(sim.activeTabId(), actions.length % 2 === 0 ? 1 : 2, '着いたタブが回数と合わない');
      });
    } catch (e) {
      failures.push(`seed=${seed} ${JSON.stringify({ timing, asleep, actions })}\n  ${e.message.split('\n')[0]}`);
    }
  }
  assert.equal(failures.length, 0, failures.join('\n'));
});

// --- 守りの処理を狙い撃ちする場面（変異テストで、ほかの試験では触れていなかったもの） ----------------------

test('遅延中に Esc で取り消す → 先読みした一覧が見えないまま片付き、タブも切り替わらない', async () => {
  for (const settings of [{ showDelayMs: 800 }, { showDelayMs: 400 }]) {
    await withSim({ settings }, async (sim) => {
      await sim.keys('+Alt', 15, '+q', 20, '-q', 100, '+Escape', 20, '-Escape', 100, '-Alt');
      await sim.run(1200);
      assert.deepEqual(sim.uiShows, []);
      assert.equal(sim.ui, null, '見えない一覧が残っている');
      assert.equal(sim.activeTabId(), 1);
    });
  }
});

test('Ctrl 解放通知の Shift で、内部ページへの短押しが逆送りにならない', async () => {
  await withSim({ tabs: [{ url: A }, { url: NEWTAB }, { url: B }], settings: { showDelayMs: 120 } }, async (sim) => {
    // Karabiner は Ctrl 解放の直後に Cmd+Shift+9 を送る。ブラウザが 9 を受けても、
    // Shift / Meta の単独イベントは一覧の表示前にページへ届き得る。
    await sim.keys('+Control', 25, '+q', 15, '-q', 20, '-Control', 5, '+Shift', 5, '+Meta', 30, '-Shift', '-Meta', 250);
    assert.deepEqual(sim.uiShows, []);
    assert.equal(sim.activeTabId(), 2);
  });
});

test('他のウィンドウにタブがあっても、一覧と短押しは元のウィンドウ内だけ', async () => {
  await withSim({ settings: { showDelayMs: 100, scope: 'all' } }, async (sim) => {
    // 先頭タブだけ元のウィンドウに残し、ほかのタブを別ウィンドウに移す。
    sim.windows.push({ ...sim.windows[0], id: 2, focused: false });
    sim.tabs.get(2).windowId = 2;
    sim.tabs.get(3).windowId = 2;
    sim.tabs.get(2).active = true;

    await sim.keys('+Control', 10, '+Shift', '+q', 15, '-q', '-Shift', '-Control', 300);
    assert.equal(sim.tabs.get(1).active, true);
    assert.equal(sim.tabs.get(2).active, true);
    assert.deepEqual(sim.uiShows, []);

    await sim.keys('+Control', 10, '+Shift', '+q', 15, '-q', '-Shift', 350);
    assert.deepEqual(sim.ui?.items.map((tab) => tab.id), [1]);
    sim.up('Control');
    await sim.run(300);
    assert.equal(sim.tabs.get(1).active, true);
    assert.equal(sim.windows.find((win) => win.focused)?.id, 1);
  });
});

test('タブが 1 つだけ: 素早く押しても切り替え先が無く、先読みした一覧も残らない', async () => {
  await withDefault({ tabs: [{ url: A }] }, async (sim) => {
    await sim.tap({ hold: 50 });
    await sim.run(1000);
    assert.deepEqual(sim.uiShows, []);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 1);
  });
});

test('既知の限界: ページの処理の遅れ（80ms）が「離してから次に押すまで」（45ms）より長いと、2 回目を「押したまま 2 回押した」と区別できない。それでも一覧は残らない', async () => {
  // 2 回目のショートカットが届いた時点で、ページはまだ 1 回目の「離した」を処理していないので、誰にも分からない。
  // その場合は一覧を出し（選択は 1 つ先）、離せば確定する。固まったり一覧が残ったりしないことを確かめる
  for (const fifo of [true, false]) {
    await withSim({ fifo, keyLatency: 80, cmdLatency: 6 }, async (sim) => {
      await sim.tap({ hold: 60, qAt: 8, qHold: 20 });
      await sim.run(45);
      await sim.tap({ hold: 1300, qAt: 8, qHold: 20 });
      await sim.run(800);
      assert.equal(sim.uiShows.length, 1);
      assert.equal(sim.ui, null, '一覧が残っている');
    });
  }
});

test('順番が入れ替わる: 切り替えの blur が遅れたキー操作を追い越しても、次の押下を取りこぼさない（乱数の種 133 の再現）', async () => {
  // タブ A で押した ⌥ の処理が、A が裏に回った blur より後になり、A の記録が「押したまま」で残る。
  // 次に A へ戻って押した ⌥ を新しい押下として記録しないと、その回の「離した」を判断できず一覧が出てしまう
  await withSim({ fifo: false, keyLatency: 26, cmdLatency: 83, msgLatency: 7, wakeMs: 262, uiLoadMs: 134 }, async (sim) => {
    for (const [hold, qAt, gap, mod] of [
      [245, 8, 52, 'Alt'],
      [110, 5, 375, 'Alt'],
      [397, 6, 293, 'Alt'],
      [136, 8, 204, 'Control'],
    ]) {
      await sim.tap({ mod, hold, qAt, qHold: 25 });
      await sim.run(gap);
    }
    await sim.run(2000);
    assert.deepEqual(sim.uiShows, []);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 1);
  });
});

// --- 修飾キーを押した時点での先読み（2026-12-05: 遅延は修飾キーを押した時刻から測る） -----------------

test('⌃ を 0.2 秒押してから Q（Tab）を一瞬 → Q を押した瞬間に一覧が出て、離すと直前のタブ', async () => {
  for (const timing of TIMINGS) {
    for (const asleep of [false, true]) {
      for (const mod of ['Control', 'Alt']) {
        await withDefault({ ...timing, asleep, mod }, async (sim) => {
          if (asleep) sim.sleepSw();
          await sim.keys(`+${mod}`, 200, '+q', 20, '-q', 400);
          assert.equal(sim.uiShows.length, 1);
          // ⌃ を押した時点で SW を起こして一覧を読み込んであるので、Q から先は往復だけ
          const sinceQ = sim.uiShows[0].t - 200;
          const budget = timing.cmdLatency + 4 * (timing.keyLatency + (timing.msgLatency ?? 1)) + 20;
          assert.ok(sinceQ <= budget, `Q から ${sinceQ}ms（上限 ${budget}ms）`);
          sim.up(mod);
          await sim.run(800);
          assert.equal(sim.ui, null, '離したのに一覧が残っている');
          assert.equal(sim.activeTabId(), 2);
        });
      }
    }
  }
});

test('⌃ を押してから Q を押すまでの時間で、出る・出ないが決まる（両方をすぐ離す）', async () => {
  for (const qAt of [5, 20, 40, 60, 130, 200, 350]) {
    await withDefault({ qAt }, async (sim) => {
      await sim.keys('+Control', qAt, '+q', 15, '-q', 15, '-Control');
      await sim.run(1000);
      // 0.1 秒より前に両方離せば出ない。⌃ を 0.1 秒以上押してから Q なら一瞬出る（AltTab と同じ）
      assert.equal(sim.uiShows.length, qAt + 30 < 100 ? 0 : 1, `⌃ から ${qAt}ms で Q`);
      assert.equal(sim.ui, null, '一覧が残っている');
      assert.equal(sim.activeTabId(), 2);
    });
  }
});

test('⌃ / ⌥ だけ押して離す（ショートカットなし）→ 先読みした一覧は見えないまま片付き、タブも変わらない', async () => {
  for (const mod of ['Control', 'Alt']) {
    for (const hold of [20, 150, 600, 3000]) {
      for (const asleep of [false, true]) {
        await withDefault({ mod, hold, asleep }, async (sim) => {
          if (asleep) sim.sleepSw();
          await sim.keys(`+${mod}`, hold, `-${mod}`);
          await sim.run(1000);
          assert.deepEqual(sim.uiShows, []);
          assert.equal(sim.ui, null, '見えない一覧が残っている');
          assert.equal(sim.activeTabId(), 1);
        });
      }
    }
  }
});

test('⌃A など、ページで使う組み合わせ → 一覧は出ず、先読みも残らない。直後の ⌃Q はいつもどおり', async () => {
  await withDefault({}, async (sim) => {
    for (const key of ['a', 'e', 'k', 'n']) await sim.keys('+Control', 30, `+${key}`, 20, `-${key}`, 30, '-Control', 80);
    await sim.run(800);
    assert.deepEqual(sim.uiShows, []);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 1);
    // ⌃ を押したまま A → そのまま Q（押し直さない）。ページのキーで先読みを取り消した後でも、遅延して一覧が出る
    await sim.keys('+Control', 30, '+a', 20, '-a', 30, '+q', 20, '-q', 500);
    assert.equal(sim.uiShows.length, 1);
    sim.up('Control');
    await sim.run(800);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 2);
  });
});

test('⌃ を押したまま別のタブへ（マウスなど）→ 先読みは片付き、そのタブで ⌃Q しても一覧は 1 つだけ', async () => {
  await withDefault({}, async (sim) => {
    await sim.keys('+Control', 50);
    await sim.activate(3);
    await sim.run(50);
    sim.up('Control');
    await sim.run(800);
    assert.equal(sim.ui, null, '前のタブの見えない一覧が残っている');
    await sim.keys('+Control', 200, '+q', 20, '-q', 300);
    assert.equal(sim.uiShows.length, 1);
    assert.equal(sim.uiShows[0].tabId, 3);
    sim.up('Control');
    await sim.run(800);
    assert.equal(sim.ui, null);
    assert.equal(sim.activeTabId(), 1);
  });
});

test('⌃ だけ押して離し、すぐ押し直して ⌃Q を素早く → 一覧は出ない（押し直した時刻から測る）', async () => {
  for (const timing of TIMINGS) {
    for (const [first, gap] of [
      [150, 60],
      [300, 150],
      [500, 300],
    ]) {
      await withDefault({ ...timing, first, gap }, async (sim) => {
        await sim.keys('+Control', first, '-Control', gap, '+Control', 10, '+q', 15, '-q', 20, '-Control');
        await sim.run(1000);
        assert.deepEqual(sim.uiShows, [], '前の押下から測って一覧を出してしまった');
        assert.equal(sim.ui, null);
        assert.equal(sim.activeTabId(), 2);
      });
    }
  }
});

test('⌃ を押したまま ⌃A・⌃E を続けて打つ → その間に先読みした一覧は片付く（押しっぱなしでも残さない）', async () => {
  await withDefault({}, async (sim) => {
    await sim.keys('+Control', 30, '+a', 20, '-a', 60, '+e', 20, '-e', 700);
    assert.equal(sim.ui, null, '⌃ を押している間、見えない一覧が残っている');
    sim.up('Control');
    await sim.run(500);
    assert.deepEqual(sim.uiShows, []);
    assert.equal(sim.activeTabId(), 1);
  });
});
