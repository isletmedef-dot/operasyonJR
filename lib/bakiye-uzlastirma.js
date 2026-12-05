'use strict';
/**
 * BAKİYE UZLAŞTIRMASI (3. aşama, açılışta bir kez) — tüm öğrenciler.
 *
 * NEDEN: Paket bakiyesi iki yerde tutuluyor — haklar tablosunda (rights.kalan_dk) ve
 * hareket defterinde. Elle yapılan bakiye düzenlemeleri yalnızca haklar tablosunu
 * değiştirdiği için ikisi zamanla ayrışıyor: 9.900 TL kullanılmış görünürken haklar
 * tablosunda 10.000 TL duruyor. Döküm satır zinciri defteri, panel ise haklar tablosunu
 * okuduğundan aynı öğrenci için iki farklı "kalan" çıkıyordu.
 *
 * KURAL (kullanıcının kendi tanımı): kalan = ilk bakiye - kullanılan.
 *   ilk bakiye  = SUM(rights.miktar_dk)      (dökümdeki "Paket ilk bakiyesi")
 *   kullanılan  = SUM(logs.paketten_dusen)   (dökümdeki "Paketten düşülen")
 *
 * NE YAPAR: her öğrenci için hedef bakiyeyi hesaplar; haklar tablosundaki toplamla
 * farklıysa farkı ana hakka uygular, ana/bonus dengesini korur (kalan = ana + bonus),
 * durumu günceller (kalan > 0 ise 'Aktif', 0 ise 'Tükendi') ve 'Bakiye Uzlaştırması'
 * adıyla defterde iz bırakır.
 *
 * GÜVENLİK: fark 0,01 TL'den küçükse dokunmaz (tekrar çalıştırmak zararsız). Bakiye
 * hiçbir zaman eksiye düşmez. Yazmadan önce veritabanı dosyasının kopyası alınır; her
 * şey tek transaction içindedir; açılışı bloke etmez.
 */
const fs = require('fs');
const path = require('path');

const SURUM = 'bakiye_uzlastirma_v1';
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));

async function tablolarHazir(dbGet, deneme = 25) {
    for (let i = 0; i < deneme; i++) {
        try {
            await dbGet('SELECT COUNT(*) AS n FROM logs');
            await dbGet('SELECT COUNT(*) AS n FROM rights');
            await dbGet('SELECT COUNT(*) AS n FROM right_movements');
            return true;
        } catch (e) { await bekle(200); }
    }
    return false;
}

async function uygula({ dbGet, dbAll, dbRun, withTransaction, dbPath }) {
    if (!await tablolarHazir(dbGet)) {
        console.warn('[uzlastirma] şema hazır değil, bu açılışta atlandı.');
        return { atlandi: true, sebep: 'şema hazır değil' };
    }

    // Yalnızca BİR KEZ çalışır: sonradan panelden elle yapılan bakiye düzeltmeleri
    // kalıcı olsun diye tekrar tekrar hesaplamıyoruz.
    const isaret = await dbGet('SELECT value FROM settings WHERE key = ?', [SURUM]);
    if (isaret && isaret.value) {
        console.log('[uzlastirma] daha önce uygulanmış, atlandı.');
        return { atlandi: true, sebep: 'daha önce uygulandı' };
    }

    const ogrenciler = await dbAll(`SELECT DISTINCT child_id FROM rights WHERE hak_tipi = 'PAKET'`);
    const plan = [];

    for (const { child_id } of ogrenciler) {
        const haklar = await dbAll(`SELECT * FROM rights WHERE child_id = ? AND hak_tipi = 'PAKET'
                                    ORDER BY miktar_dk DESC, tanim_tarihi ASC, hak_id ASC`, [child_id]);
        if (!haklar.length) continue;
        const ilk = haklar.reduce((a, r) => a + Number(r.miktar_dk || 0), 0);
        const kul = await dbGet(`SELECT COALESCE(SUM(paketten_dusen), 0) AS t FROM logs WHERE child_id = ?`, [child_id]);
        const hedef = Math.max(0, Math.round((ilk - Number((kul || {}).t || 0)) * 100) / 100);
        const mevcut = haklar.reduce((a, r) => a + Number(r.kalan_dk || 0), 0);
        const fark = Math.round((hedef - mevcut) * 100) / 100;
        if (Math.abs(fark) < 0.01) continue;                 // sapma yok -> dokunma
        const ogr = await dbGet('SELECT student_name FROM students WHERE child_id = ?', [child_id]);
        plan.push({ child_id, ad: (ogr || {}).student_name || child_id, ilk, kullanim: ilk - hedef, mevcut, hedef, fark, hak: haklar[0] });
    }

    if (!plan.length) {
        console.log('[uzlastirma] sapma yok: tüm paket bakiyeleri kullanımla uyuşuyor.');
        await dbRun('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
            [SURUM, JSON.stringify({ durum: 'sapma yok', tarih: new Date().toISOString(), ogrenci: 0 })]);
        return { degisiklik: 0 };
    }

    try {
        if (dbPath && fs.existsSync(dbPath)) {
            const y = dbPath + '.yedek-uzlastirma-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            fs.copyFileSync(dbPath, y);
            console.log('[uzlastirma] Veritabanı yedeği: ' + path.basename(y));
        }
    } catch (e) { console.warn('[uzlastirma] yedek alınamadı (devam ediliyor): ' + e.message); }

    const satirlar = [];
    await withTransaction(async () => {
        for (const p of plan) {
            const r = p.hak;
            let yAna = Number(r.kalan_ana_para || 0);
            let yBon = Number(r.kalan_bonus || 0);
            if (p.fark > 0) {
                yBon += p.fark;                              // artış bonus tarafına
            } else {
                let d = -p.fark;                             // azalış: önce bonus, sonra ana para
                const bonDus = Math.min(yBon, d);
                yBon -= bonDus; d -= bonDus;
                if (d > 0) yAna = Math.max(0, yAna - d);
            }
            const yeni = Math.round((yAna + yBon) * 100) / 100;
            const durum = yeni > 0 ? 'Aktif' : 'Tükendi';

            await dbRun(`UPDATE rights SET kalan_dk = ?, kalan_ana_para = ?, kalan_bonus = ?, durum = ? WHERE hak_id = ?`,
                [yeni, yAna, yBon, durum, r.hak_id]);
            await dbRun(`INSERT INTO right_movements
                    (hareket_id, tarih, child_id, hak_id, islem, hak_tipi, degisim_dk, onceki_kalan_dk,
                     yeni_kalan_dk, kaynak, aciklama, log_id, personel)
                 VALUES (?, ?, ?, ?, 'Bakiye Uzlaştırması', 'PAKET', ?, ?, ?, 'Sistem', ?, NULL, 'Sistem')`,
                ['MOV-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), new Date().toISOString(),
                    p.child_id, r.hak_id, p.fark, p.mevcut, p.hedef,
                    'Bakiye kullanımdan yeniden hesaplandı: ilk ' + p.ilk + ' - kullanılan ' + Math.round(p.kullanim * 100) / 100 +
                    ' = ' + p.hedef + ' TL (kayıtta ' + p.mevcut + ' TL yazıyordu).']);

            satirlar.push(String(p.ad).slice(0, 20).padEnd(20) + ' ' + p.mevcut + ' -> ' + p.hedef + ' TL' +
                '  (ilk ' + p.ilk + ' - kullanılan ' + Math.round(p.kullanim * 100) / 100 + ')');
        }

        await dbRun('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
            [SURUM, JSON.stringify({ durum: 'uygulandı', tarih: new Date().toISOString(), ogrenci: satirlar.length })]);
    });

    console.log('[uzlastirma] ' + satirlar.length + ' öğrencinin paket bakiyesi kullanımdan yeniden hesaplandı:');
    satirlar.forEach((s) => console.log('[uzlastirma]   ' + s));
    return { degisiklik: satirlar.length };
}

module.exports = { uygula, SURUM };
