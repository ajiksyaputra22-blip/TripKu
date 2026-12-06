import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { createNotification } from "@/lib/notifications";
import { calculatePaymentDeadline, cancelExpiredBookings } from "@/lib/booking-expiration";
import { completeFinishedTrips } from "@/lib/trip-completion";

export async function GET(request: Request) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Silakan login terlebih dahulu." }, { status: 401 });
    }

    // Jalankan pembatalan otomatis untuk pesanan yang telah melewati batas 45 menit
    await cancelExpiredBookings();
    // Selesaikan otomatis perjalanan/paket yang telah melewati tanggal selesai
    await completeFinishedTrips();

    const { searchParams } = new URL(request.url);
    const status = searchParams.get("status");

    const whereClause: any = {};
    if (status && status !== "ALL") {
      if (status === "WAITING_PAYMENT") {
        whereClause.status = {
          in: ["WAITING_PAYMENT", "WAITING_DP_PAYMENT", "NEEDS_PELUNASAN", "PENDING", "UNPAID"],
        };
      } else if (status === "WAITING_VERIFICATION") {
        whereClause.status = "WAITING_VERIFICATION";
      } else if (status === "CONFIRMED") {
        whereClause.status = {
          in: ["CONFIRMED", "PAID", "ACTIVE"],
        };
      } else if (status === "COMPLETED") {
        whereClause.status = "COMPLETED";
      } else if (status === "CANCELLED") {
        whereClause.status = {
          in: ["CANCELLED", "REJECTED"],
        };
      } else {
        whereClause.status = status;
      }
    }

    if (session.role === "CUSTOMER") {
      whereClause.customerId = session.userId;
    } else if (session.role === "TRAVEL") {
      whereClause.package = {
        travelId: session.travelId,
      };
      // REQ-4.1: Pesanan belum bayar/DP tidak masuk ke daftar pemesanan Admin Travel
      if (!status || status === "ALL") {
        whereClause.status = {
          notIn: ["WAITING_PAYMENT", "WAITING_DP_PAYMENT"],
        };
      }
    } else if (session.role !== "ADMIN") {
      return NextResponse.json({ error: "Akses tidak diizinkan." }, { status: 403 });
    }

    const bookings = await prisma.booking.findMany({
      where: whereClause,
      include: {
        package: {
          include: {
            travel: {
              select: {
                businessName: true,
                phone: true,
                bankName: true,
                bankAccount: true,
                bankHolder: true,
              },
            },
          },
        },
        participants: true,
        payments: true,
        customer: {
          select: {
            name: true,
            email: true,
            phone: true,
          },
        },
        trips: {
          include: {
            tripRoom: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json({ bookings });
  } catch (error) {
    console.error("Fetch bookings error:", error);
    return NextResponse.json({ error: "Gagal memuat daftar pemesanan." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session || session.role !== "CUSTOMER") {
      return NextResponse.json(
        { error: "Hanya akun Customer yang dapat melakukan pemesanan paket wisata." },
        { status: 403 }
      );
    }

    const body = await request.json();
    const { packageId, participantCount, participants, notes, paymentPlan, selectedDate } = body;

    if (!packageId || !participantCount || !participants || !Array.isArray(participants)) {
      return NextResponse.json(
        { error: "Data paket dan peserta tidak lengkap." },
        { status: 400 }
      );
    }

    if (participants.length !== parseInt(participantCount)) {
      return NextResponse.json(
        { error: `Jumlah data peserta (${participants.length}) harus sama dengan jumlah booking (${participantCount}).` },
        { status: 400 }
      );
    }

    for (const p of participants) {
      if (!p.name || !p.identityNumber) {
        return NextResponse.json(
          { error: "Nama dan Nomor Identitas (KTP/Passport) seluruh peserta wajib diisi." },
          { status: 400 }
        );
      }
      // Validate NIK exactly 16 digits
      const nik = p.identityNumber.replace(/\D/g, "");
      if (nik.length !== 16) {
        return NextResponse.json(
          { error: `NIK peserta "${p.name}" harus tepat 16 digit (terdeteksi: ${nik.length} digit).` },
          { status: 400 }
        );
      }
    }

    const pkg: any = await prisma.package.findUnique({
      where: { id: packageId },
      include: {
        priceTiers: { orderBy: { minPax: "asc" } },
      },
    });

    if (!pkg) {
      return NextResponse.json({ error: "Paket wisata tidak ditemukan." }, { status: 404 });
    }

    const isPrivateTrip = pkg.tripType === "PRIVATE";

    // REQ-3.1: Batas waktu pemesanan (HANYA BERLAKU UNTUK OPEN TRIP)
    // Untuk PRIVATE TRIP: paket aktif terus & tanggal bebas dipilih customer
    const now = new Date();
    if (!isPrivateTrip) {
      let isExpired = false;
      if (pkg.bookingDeadline) {
        const deadline = new Date(pkg.bookingDeadline);
        if (deadline.getUTCHours() === 0 && deadline.getUTCMinutes() === 0) {
          deadline.setUTCHours(23, 59, 59, 999);
        }
        isExpired = now.getTime() > deadline.getTime();
      } else if (pkg.departureDate) {
        isExpired = new Date(pkg.departureDate).getTime() - now.getTime() <= 1 * 24 * 60 * 60 * 1000;
      }

      if (pkg.status !== "PUBLISHED" || isExpired) {
        if (pkg.status === "PUBLISHED" && isExpired) {
          await prisma.package.update({
            where: { id: pkg.id },
            data: { status: "INACTIVE" },
          });
        }
        return NextResponse.json(
          { error: "Batas waktu pemesanan untuk paket ini telah ditutup. Paket sudah tidak dapat dipesan." },
          { status: 400 }
        );
      }

      if (pkg.quotaLeft < participantCount) {
        return NextResponse.json(
          { error: `Sisa kuota paket tidak mencukupi. Sisa kuota: ${pkg.quotaLeft} orang.` },
          { status: 400 }
        );
      }
    } else {
      // Validasi khusus PRIVATE TRIP
      if (pkg.status !== "PUBLISHED") {
        return NextResponse.json(
          { error: "Paket private trip ini sedang tidak aktif." },
          { status: 400 }
        );
      }

      if (!selectedDate) {
        return NextResponse.json(
          { error: "Silakan pilih tanggal keberangkatan untuk paket Private Trip." },
          { status: 400 }
        );
      }

      const reqDate = new Date(selectedDate);
      if (isNaN(reqDate.getTime())) {
        return NextResponse.json(
          { error: "Format tanggal keberangkatan tidak valid." },
          { status: 400 }
        );
      }

      // Pastikan tanggal tidak di masa lalu
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      if (reqDate.getTime() < todayStart.getTime()) {
        return NextResponse.json(
          { error: "Tanggal keberangkatan tidak boleh di masa lampau." },
          { status: 400 }
        );
      }

      const durationDays = pkg.durationDays || 1;
      const reqEnd = new Date(reqDate);
      reqEnd.setUTCDate(reqEnd.getUTCDate() + durationDays - 1);

      // Hitung occupancy pada hari-hari yang overlap
      const dailyQuota = pkg.dailyQuota || pkg.capacity || 10;
      const earliestStart = new Date(reqDate);
      earliestStart.setUTCDate(earliestStart.getUTCDate() - (durationDays - 1));

      const overlappingBookings = await (prisma.booking as any).findMany({
        where: {
          packageId,
          selectedDate: {
            gte: earliestStart,
            lte: reqEnd,
          },
          status: {
            notIn: ["CANCELLED"],
          },
        },
        select: {
          participantCount: true,
          selectedDate: true,
        },
      });

      const dailyOccupancy: Record<string, number> = {};
      for (const b of overlappingBookings) {
        if (!b.selectedDate) continue;
        const bStart = new Date(b.selectedDate);
        const bEnd = new Date(bStart);
        bEnd.setUTCDate(bEnd.getUTCDate() + durationDays - 1);

        const cur = new Date(bStart);
        while (cur <= bEnd) {
          const key = cur.toISOString().substring(0, 10);
          dailyOccupancy[key] = (dailyOccupancy[key] || 0) + b.participantCount;
          cur.setUTCDate(cur.getUTCDate() + 1);
        }
      }

      // Cek apakah ada hari yang melebihi kuota
      const cur = new Date(reqDate);
      while (cur <= reqEnd) {
        const key = cur.toISOString().substring(0, 10);
        const currentOcc = dailyOccupancy[key] || 0;
        const remaining = dailyQuota - currentOcc;
        if (currentOcc + parseInt(participantCount) > dailyQuota) {
          return NextResponse.json(
            {
              error: `Kuota harian tidak mencukupi untuk tanggal ${key}. Sisa kuota pada hari tersebut hanya ${Math.max(0, remaining)} orang. Silakan pilih tanggal lain atau kurangi jumlah rombongan.`,
            },
            { status: 400 }
          );
        }
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
    }

    const count = parseInt(participantCount);
    let unitPrice = pkg.price;
    const pricingType = pkg.pricingType || "FIXED";

    // Validasi & penentuan harga berdasarkan metode pricing (Harga Tetap vs Harga Custom)
    if (pricingType === "CUSTOM") {
      const matchedTier = pkg.priceTiers?.find(
        (t: any) => count >= t.minPax && count <= t.maxPax
      );

      if (!matchedTier) {
        const availableRanges = (pkg.priceTiers || [])
          .map((t: any) => `${t.minPax}–${t.maxPax} pax (Rp${t.price.toLocaleString("id-ID")}/org)`)
          .join(", ");
        return NextResponse.json(
          {
            error: `Jumlah peserta (${count} orang) tidak termasuk dalam rentang harga yang tersedia untuk paket ini (${availableRanges || "belum ada rentang harga"}). Pemesanan ditolak.`,
          },
          { status: 400 }
        );
      }

      unitPrice = matchedTier.price;
    }

    const adminFeePerPerson = 5000;
    const adminFeeTotal = adminFeePerPerson * count;
    const subtotal = unitPrice * count;
    const totalPrice = subtotal + adminFeeTotal;
    const bookingCode = `WST-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;

    // Determine payment scheme chosen by customer (DP vs Full Payment)
    const dpPercentage = pkg.dpPercentage || 0;
    const isDPChosen = (paymentPlan === "DP" || !paymentPlan) && dpPercentage > 0;
    const dpAmount = isDPChosen ? Math.ceil(totalPrice * dpPercentage / 100) : 0;

    // Tetapkan batas waktu pembayaran 45 menit sejak customer menekan tombol Konfirmasi & Lanjut Pembayaran
    const paymentStartedAt = new Date();
    const paymentDeadline = calculatePaymentDeadline(paymentStartedAt);

    const newBooking = await (prisma.booking as any).create({
      data: {
        bookingCode,
        customerId: session.userId,
        packageId,
        participantCount: count,
        pricingType,
        pricePerPerson: unitPrice,
        totalPrice,
        adminFeeTotal,
        dpAmount,
        dpPaid: false,
        notes,
        selectedDate: isPrivateTrip && selectedDate ? new Date(selectedDate) : null,
        paymentStartedAt,
        paymentDeadline,
        // If customer chose DP and package allows DP, set WAITING_DP_PAYMENT; otherwise WAITING_PAYMENT
        status: isDPChosen ? "WAITING_DP_PAYMENT" : "WAITING_PAYMENT",
        participants: {
          create: participants.map((p: any) => ({
            name: p.name,
            identityNumber: p.identityNumber,
            birthDate: p.birthDate ? new Date(p.birthDate) : null,
            emergencyContact: p.emergencyContact || null,
            phone: p.phone || null,
          })),
        },
      },
      include: {
        package: true,
        participants: true,
      },
    });

    // Update customer phone if provided and not yet set
    const primaryPhone = participants[0]?.phone;
    if (primaryPhone) {
      await prisma.user.update({
        where: { id: session.userId },
        data: { phone: primaryPhone },
      }).catch(() => { });
    }

    // REQ-4.1: Kuota trip TIDAK berkurang sebelum pembayaran/DP dikonfirmasi.
    // Quota decrement dipindahkan ke verifikasi pembayaran / payment confirmation.

    // Kirim notifikasi ke customer
    await createNotification({
      userId: session.userId,
      type: "BOOKING",
      title: "Pemesanan Berhasil Dibuat",
      message: `Pemesanan Anda untuk paket "${pkg.name}" (Kode: ${bookingCode}) telah berhasil dibuat. Silakan lakukan pembayaran.`,
      link: "/customer/bookings",
    });

    // Kirim notifikasi ke pihak travel (owner)
    const travelOwner = await prisma.travel.findUnique({
      where: { id: pkg.travelId },
      select: { userId: true },
    });
    if (travelOwner?.userId) {
      await createNotification({
        userId: travelOwner.userId,
        type: "BOOKING",
        title: "Pesanan Baru Masuk!",
        message: `Ada pelanggan baru yang memesan paket "${pkg.name}" (Kode: ${bookingCode}) untuk ${count} orang. Segera tunggu dan tinjau bukti pembayaran.`,
        link: "/travel/payments",
      });
    }

    return NextResponse.json({ success: true, booking: newBooking });
  } catch (error) {
    console.error("Create booking error:", error);
    return NextResponse.json({ error: "Gagal membuat pemesanan." }, { status: 500 });
  }
}

