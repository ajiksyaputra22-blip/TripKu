import prisma from "@/lib/prisma";
import { createNotification } from "@/lib/notifications";
import { isTripPastEndDate } from "@/lib/utils";

const PAID_BOOKING_STATUSES = ["CONFIRMED", "PAID", "DP_PAID", "NEEDS_PELUNASAN"];

let activeCompletionRun: Promise<number> | null = null;

/**
 * Menyelesaikan secara otomatis semua perjalanan (Trip), pesanan (Booking),
 * dan paket Open Trip (Package) yang telah melewati tanggal selesai
 * (scheduleDate + durationDays - 1 sudah berakhir dalam zona waktu WIB),
 * meskipun pihak travel atau tour guide belum menekan tombol selesai.
 */
export async function completeFinishedTrips(): Promise<number> {
  if (activeCompletionRun) {
    return activeCompletionRun;
  }

  activeCompletionRun = runCompleteFinishedTrips().finally(() => {
    activeCompletionRun = null;
  });

  return activeCompletionRun;
}

async function runCompleteFinishedTrips(): Promise<number> {
  try {
    // 1. Cari seluruh trip yang masih SCHEDULED atau ONGOING
    const activeTrips = await prisma.trip.findMany({
      where: {
        status: { in: ["SCHEDULED", "ONGOING"] },
      },
      include: {
        package: {
          select: {
            id: true,
            name: true,
            tripType: true,
            durationDays: true,
            departureDate: true,
            status: true,
            travel: { select: { userId: true } },
          },
        },
        booking: {
          select: {
            id: true,
            customerId: true,
            bookingCode: true,
            status: true,
          },
        },
        assignments: {
          where: { status: "ACCEPTED" },
          select: { workerId: true },
        },
      },
    });

    const expiredTrips = activeTrips.filter((trip) =>
      isTripPastEndDate(trip.scheduleDate, trip.package?.durationDays || 1)
    );

    let completedCount = 0;
    const touchedOpenPackageIds = new Set<string>();

    for (const trip of expiredTrips) {
      // Transisi atomik untuk mencegah duplikasi pada request paralel
      const updated = await prisma.trip.updateMany({
        where: {
          id: trip.id,
          status: { in: ["SCHEDULED", "ONGOING"] },
        },
        data: { status: "COMPLETED" },
      });

      if (updated.count === 0) continue;
      completedCount++;

      const durationDays = trip.package?.durationDays || 1;
      const packageName = trip.package?.name || "Wisata";
      const customerIdsToNotify = new Set<string>();

      // 2. Selesaikan booking terkait
      if (trip.bookingId && trip.booking) {
        if (PAID_BOOKING_STATUSES.includes(trip.booking.status)) {
          await prisma.booking.update({
            where: { id: trip.bookingId },
            data: { status: "COMPLETED" },
          });
        }
        if (trip.booking.customerId) {
          customerIdsToNotify.add(trip.booking.customerId);
        }
      } else if (trip.packageId && trip.package?.tripType !== "PRIVATE") {
        // Trip kolektif Open Trip tanpa bookingId langsung
        const openBookings = await prisma.booking.findMany({
          where: {
            packageId: trip.packageId,
            status: { in: PAID_BOOKING_STATUSES },
          },
          select: { id: true, customerId: true },
        });
        if (openBookings.length > 0) {
          await prisma.booking.updateMany({
            where: { id: { in: openBookings.map((b) => b.id) } },
            data: { status: "COMPLETED" },
          });
          openBookings.forEach((b) => {
            if (b.customerId) customerIdsToNotify.add(b.customerId);
          });
        }
      }

      // 3. Tambahkan totalWorkDays untuk kru yang menerima penugasan (seperti manual complete)
      for (const assignment of trip.assignments) {
        await prisma.workerProfile
          .updateMany({
            where: { userId: assignment.workerId },
            data: { totalWorkDays: { increment: durationDays } },
          })
          .catch(() => {});
      }

      // 4. Tandai paket Open Trip untuk evaluasi status COMPLETED
      if (trip.packageId && trip.package?.tripType !== "PRIVATE") {
        touchedOpenPackageIds.add(trip.packageId);
      }

      // 5. Kirim notifikasi ke customer (sama seperti saat penyelesaian manual)
      for (const customerId of customerIdsToNotify) {
        await createNotification({
          userId: customerId,
          type: "TRIP_UPDATE",
          title: "Perjalanan Telah Selesai! 🎉",
          message: `Perjalanan paket wisata "${packageName}" telah selesai dilaksanakan sesuai jadwal. Terima kasih telah berwisata bersama kami! Jangan lupa berikan ulasan Anda.`,
          link: "/customer/bookings",
        }).catch(() => {});
      }

      // 6. Informasikan juga ke pihak Travel bahwa trip otomatis selesai sesuai tanggal berakhir
      if (trip.package?.travel?.userId) {
        await createNotification({
          userId: trip.package.travel.userId,
          type: "TRIP_UPDATE",
          title: "Perjalanan Selesai Otomatis",
          message: `Perjalanan paket "${packageName}" telah melewati tanggal selesai dan otomatis ditandai Selesai oleh sistem.`,
          link: "/travel/booking-history",
        }).catch(() => {});
      }
    }

    // 7. Pastikan Open Trip yang seluruh perjalanannya sudah selesai (termasuk paket yang sebelumnya INACTIVE karena deadline lewat)
    //    memiliki status Package = COMPLETED dan tidak ada booking berbayar yang tertinggal
    const candidateOpenPackages = await prisma.package.findMany({
      where: {
        tripType: { not: "PRIVATE" },
        status: { in: ["PUBLISHED", "INACTIVE"] },
        ...(touchedOpenPackageIds.size > 0
          ? {
              OR: [
                { id: { in: Array.from(touchedOpenPackageIds) } },
                { trips: { some: { status: "COMPLETED" } } },
                { bookings: { some: { status: { in: [...PAID_BOOKING_STATUSES, "COMPLETED"] } } } },
              ],
            }
          : {
              OR: [
                { trips: { some: { status: "COMPLETED" } } },
                { bookings: { some: { status: { in: PAID_BOOKING_STATUSES } } } },
              ],
            }),
      },
      select: {
        id: true,
        departureDate: true,
        durationDays: true,
        trips: {
          where: { status: { in: ["SCHEDULED", "ONGOING"] } },
          select: { id: true },
        },
      },
    });

    for (const pkg of candidateOpenPackages) {
      if (pkg.trips.length > 0) continue; // Masih ada trip aktif pada paket ini
      if (!isTripPastEndDate(pkg.departureDate, pkg.durationDays || 1)) continue;

      await prisma.booking
        .updateMany({
          where: {
            packageId: pkg.id,
            status: { in: PAID_BOOKING_STATUSES },
          },
          data: { status: "COMPLETED" },
        })
        .catch(() => {});

      await prisma.package
        .updateMany({
          where: {
            id: pkg.id,
            status: { in: ["PUBLISHED", "INACTIVE"] },
          },
          data: { status: "COMPLETED" },
        })
        .catch(() => {});
    }

    return completedCount;
  } catch (error) {
    console.error("Error completeFinishedTrips:", error);
    return 0;
  }
}
