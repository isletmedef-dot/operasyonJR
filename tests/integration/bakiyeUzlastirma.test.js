'use strict';
/**
 * Bakiye uzlaştırması (lib/bakiye-uzlastirma.js).
 *
 * Kural: kalan = ilk bakiye (SUM(miktar_dk)) - kullanılan (SUM(paketten_dusen)).
 * Test edilenler: haklar tablosu kullanımdan sapmışken düzeltilmesi, kalan = ana + bonus
 * dengesinin korunması, kalan bitince durumun 'Tükendi' olması, defterde iz bırakılması,
 * sapma yokken hiçbir şey yazılmaması ve tek seferlik çalışması (elle düzenlemeyi ezmez).
 */
const path = require('path');
const { makeTempDbPath, waitForSchema, openDb, get, all, run, closeDb } = require('../helpers/db');

jest.mock('pdf-to-printer', () => ({ print: jest.fn().mockResolvedValue(undefined) }));

const DB_PATH = makeTempDbPath();
process.env.DB_PATH = DB_PATH;
process.env.SLIP_TMP_DIR = path.dirname(DB_PATH);

const { db, dbRun, dbGet, dbAll, withTransaction, bakiyeUzlastirma, DATABASE_PATH } = require('../../server.js');

let dbi;
const calistir = () => bakiyeUzlastirma.uygula({ dbGet, dbAll, dbRun, withTransaction, dbPath: DATABASE_PATH });

beforeAll(async () => { await waitForSchema(DB_PATH); dbi = openDb(DB_PATH); });
afterAll(async () => { await closeDb(dbi); await closeDb(db); });

async function ogrenci(child_id) {
    await run(dbi, `INSERT OR IGNORE INTO students (child_id, student_name, parent_name, parent_phone, created_at, status)
                    VALUES (?, ?, 'Veli', '5550000', ?, 'Aktif')`, [child_id, 'Test ' + child_id, new Date().toISOString()]);
}
async function paket(hak_id, child_id, miktar, kalan, ana, bonus) {
    await run(dbi, `INSERT INTO rights (hak_id, child_id, hak_tipi, miktar_dk, kalan_dk, kalan_ana_para,
                        kalan_bonus, kaynak, tanim_tarihi, durum)
                    VALUES (?, ?, 'PAKET', ?, ?, ?, ?, 'Test', ?, 'Aktif')`,
        [hak_id, child_id, miktar, kalan, ana, bonus, new Date().toISOString()]);
}
async function ziyaret(log_id, child_id, gun, dusen) {
    await run(dbi, `INSERT INTO logs (log_id, tarih, child_id, student_name, entry_time, duration_min, fee,
                        payment_type, paketten_dusen, status, payment_date, source_summary)
                    VALUES (?, ?, ?, ?, ?, 60, 0, 'PAKET', ?, 'KAPALI', ?, ?)`,
        [log_id, gun, child_id, 'Test ' + child_id, gun + 'T10:00:00.000Z', dusen, gun + 'T11:00:00.000Z', dusen + ' TL Paket']);
}
const bakiye = async (ch) => (await get(dbi, `SELECT COALESCE(SUM(kalan_dk),0) t FROM rights WHERE child_id = ? AND hak_tipi='PAKET'`, [ch])).t;

test('sapmış bakiyeleri kullanımdan yeniden hesaplar (10.000 ilk - 9.900 kullanılan = 100)', async () => {
    // UZ-1: ilk bakiye 10.000, haklar tablosunda hâlâ 10.000 (hiç düşülmemiş)
    await ogrenci('UZ-1');
    await paket('HAK-UZ-1', 'UZ-1', 10000, 10000, 6500, 3500);
    await ziyaret('LOG-UZ-1', 'UZ-1', '2026-11-14', 9000);
    await ziyaret('LOG-UZ-2', 'UZ-1', '2026-11-22', 900);
    // UZ-2: tüm bakiye tükenmiş olmalı
    await ogrenci('UZ-2');
    await paket('HAK-UZ-2', 'UZ-2', 10000, 10000, 10000, 0);
    await ziyaret('LOG-UZ-3', 'UZ-2', '2026-11-14', 10000);

    const sonuc = await calistir();                       // tek seferlik: iki öğrenci birlikte
    expect(sonuc.degisiklik).toBe(2);

    expect(await bakiye('UZ-1')).toBe(100);
    const r1 = await get(dbi, `SELECT * FROM rights WHERE hak_id = 'HAK-UZ-1'`);
    expect(Number(r1.kalan_dk)).toBe(100);
    expect(Number(r1.kalan_ana_para) + Number(r1.kalan_bonus)).toBe(100);   // kalan = ana + bonus
    expect(r1.durum).toBe('Aktif');

    const r2 = await get(dbi, `SELECT * FROM rights WHERE hak_id = 'HAK-UZ-2'`);
    expect(Number(r2.kalan_dk)).toBe(0);
    expect(r2.durum).toBe('Tükendi');

    const mv = await all(dbi, `SELECT * FROM right_movements WHERE child_id = 'UZ-1' AND islem = 'Bakiye Uzlaştırması'`);
    expect(mv.length).toBe(1);
    expect(Number(mv[0].onceki_kalan_dk)).toBe(10000);
    expect(Number(mv[0].yeni_kalan_dk)).toBe(100);
});

test('ikinci çalıştırma no-op (elle yapılan düzenlemeyi ezmez)', async () => {
    const sonuc = await calistir();
    expect(sonuc.atlandi).toBe(true);
    expect(await bakiye('UZ-1')).toBe(100);
});
