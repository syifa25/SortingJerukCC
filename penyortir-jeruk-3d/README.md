# OrangeSort 3D — Simulasi Penyortir Jeruk

Aplikasi simulasi conveyor dan penyortiran jeruk 3D menggunakan Three.js + Vite.

## Menjalankan aplikasi

Pastikan Node.js versi 20.19+ atau 22.12+ sudah terpasang.

```bash
npm install
npm run dev
```

Buka URL yang ditampilkan Vite (biasanya http://localhost:5173).

Untuk menguji build produksi:

```bash
npm run build
npm run preview
```

## Dataset

File dataset berada di `public/data/oranges.csv`.

Kolom wajib:
- `id`: identitas buah.
- `jenis`: `Mentah`, `Setengah Matang`, atau `Matang`.
- `warna`: `Hijau`, `Kuning`, atau `Oranye`.
- `r`, `g`, `b`: nilai RGB 0–255 yang berasal dari dataset/pembacaan sensor.

Contoh:

```csv
id,jenis,warna,r,g,b
J-001,Mentah,Hijau,76,142,55
```

Aplikasi membaca file CSV saat dimuat. Klasifikasi jenis dan warna menggunakan kolom dataset, sedangkan RGB digunakan untuk menentukan warna visual jeruk 3D. Baris dengan jenis/warna di luar kategori yang didukung akan dilewati.

**Penting:** CSV yang disertakan hanya dataset contoh agar aplikasi langsung bisa dicoba. Ganti dengan dataset hasil pengukuran/labeling kelompok sebelum dipakai sebagai hasil eksperimen atau laporan. Threshold klasifikasi belum dilatih atau dihitung otomatis dari RGB.

## Alur simulasi

1. Aplikasi membaca satu baris dataset.
2. Jeruk 3D dibuat dengan warna dari nilai RGB.
3. Jeruk bergerak di conveyor menuju area deteksi.
4. Aplikasi mengambil label jenis dan warna dari dataset.
5. Jeruk diarahkan ke wadah sesuai kombinasi jenis × warna.
6. Counter, basket, dan activity log diperbarui.

## Catatan integrasi proyek

Ini adalah **simulasi visual web**, bukan implementasi perangkat keras. Three.js tidak membaca TCS3200/TCS34725 secara langsung. Untuk proyek cloud sesuai instruksi tugas, ESP32/sensor/servo dan Blynk perlu diintegrasikan terpisah melalui backend atau koneksi realtime yang dirancang kelompok.
