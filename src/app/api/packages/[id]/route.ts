import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { VERIFIED_BOOKING_STATUSES } from "@/lib/utils";
import { completeFinishedTrips } from "@/lib/trip-completion";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await completeFinishedTrips();

    const { id } = await params;

    const pkg = await prisma.package.findFirst({
      where: {
        OR: [{ id }, { slug: id }],
      },
      include: {
        travel: {
          select: {
            id: true,
            businessName: true,
            description: true,
            logoUrl: true,
            phone: true,
            verificationStatus: true,
            bankName: true,
            bankAccount: true,
            bankHolder: true,
          },
        },
        priceTiers: {
          orderBy: { minPax: "asc" },
        },
        trips: {
          include: {
            assignments: {
              include: {
                worker: {
                  select: { id: true, name: true, phone: true, role: true, avatarUrl: true, workerProfile: true },
                },
                fee: true,
              },
            },
            checkpoints: {
              include: { user: { select: { id: true, name: true, role: true } } },
              orderBy: { reportedAt: "desc" },
            },
            tripRoom: {
              include: {
                updates: {
                  include: { user: { select: { id: true, name: true, role: true } } },
                  orderBy: { createdAt: "desc" },
                },
              },
            },
            booking: {
              include: {
                customer: { select: { id: true, name: true, email: true, phone: true, nik: true } },
                participants: true,
              },
            },
          },
          orderBy: { scheduleDate: "asc" },
        },
        bookings: {
          where: {
            status: { in: [...VERIFIED_BOOKING_STATUSES] },
          },
          include: {
            customer: { select: { id: true, name: true, email: true, phone: true, nik: true } },
            participants: true,
            payments: true,
          },
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!pkg) {
      return NextResponse.json(
        { error: "Paket wisata tidak ditemukan." },
        { status: 404 }
      );
    }

    // REQ-3.1: Auto-deactivate if past bookingDeadline (or H-1 fallback) - Khusus OPEN TRIP saja
    const now = new Date();
    let currentStatus = pkg.status;
    let isExpired = false;
    if (pkg.tripType !== "PRIVATE") {
      if (pkg.bookingDeadline) {
        const deadline = new Date(pkg.bookingDeadline);
        if (deadline.getUTCHours() === 0 && deadline.getUTCMinutes() === 0) {
          deadline.setUTCHours(23, 59, 59, 999);
        }
        isExpired = now.getTime() > deadline.getTime();
      } else if (pkg.departureDate) {
        isExpired = new Date(pkg.departureDate).getTime() - now.getTime() <= 1 * 24 * 60 * 60 * 1000;
      }

      if (pkg.status === "PUBLISHED" && isExpired) {
        await prisma.package.update({
          where: { id: pkg.id },
          data: { status: "INACTIVE" },
        });
        currentStatus = "INACTIVE";
      }
    }

    // Fetch reviews for this package
    const reviews = await prisma.review.findMany({
      where: { trip: { packageId: pkg.id } },
      include: {
        customer: {
          select: { name: true, avatarUrl: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // REQ-3.3: Rating agensi dihitung dari agregasi rating seluruh paket yang dimiliki Admin Travel tersebut
    const travelPackages = await prisma.package.findMany({
      where: { travelId: pkg.travelId },
      select: { id: true, _count: { select: { bookings: true } } },
    });

    const allAgencyReviews = await prisma.review.findMany({
      where: {
        travelId: pkg.travelId,
      },
      select: { rating: true },
    });

    const packageReviewCount = reviews.length;
    const packageRating = packageReviewCount > 0
      ? parseFloat((reviews.reduce((sum, r) => sum + r.rating, 0) / packageReviewCount).toFixed(1))
      : null;

    const avgAgencyRating = allAgencyReviews.length > 0
      ? parseFloat((allAgencyReviews.reduce((sum, r) => sum + r.rating, 0) / allAgencyReviews.length).toFixed(1))
      : null;

    // REQ: Total keseluruhan orang yang memesan paket wisata ini (hanya yang sudah di-acc verifikasi pembayaran)
    const packageBookings = await prisma.booking.findMany({
      where: {
        packageId: pkg.id,
        status: { in: [...VERIFIED_BOOKING_STATUSES] },
      },
      select: {
        participantCount: true,
      },
    });
    const totalBookedPax = packageBookings.reduce((sum, b) => sum + (b.participantCount || 1), 0);

    const enrichedPackage = {
      ...pkg,
      status: currentStatus,
      rating: packageRating,
      reviewCount: packageReviewCount,
      totalBookedPax,
      totalBookings: totalBookedPax,
      travel: {
        ...pkg.travel,
        rating: avgAgencyRating,
        reviewsCount: allAgencyReviews.length,
        packagesCount: travelPackages.length,
        totalBookings: travelPackages.reduce((acc, p) => acc + p._count.bookings, 0),
      },
    };

    return NextResponse.json({ package: enrichedPackage, reviews });
  } catch (error) {
    console.error("Get package detail error:", error);
    return NextResponse.json(
      { error: "Gagal memuat detail paket wisata." },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session || (session.role !== "TRAVEL" && session.role !== "ADMIN")) {
      return NextResponse.json(
        { error: "Akses ditolak." },
        { status: 403 }
      );
    }

    const { id } = await params;
    const body = await request.json();

    const existingPackage = await prisma.package.findUnique({
      where: { id },
    });

    if (!existingPackage) {
      return NextResponse.json(
        { error: "Paket tidak ditemukan." },
        { status: 404 }
      );
    }

    if (session.role === "TRAVEL" && existingPackage.travelId !== session.travelId) {
      return NextResponse.json(
        { error: "Anda tidak memiliki izin mengubah paket ini." },
        { status: 403 }
      );
    }

    // Cek apakah ada pesanan aktif yang masih berlangsung
    const activeBookingsCount = await prisma.booking.count({
      where: {
        packageId: id,
        status: { in: ["CONFIRMED", "PAID", "DP_PAID", "WAITING_PAYMENT", "WAITING_DP_PAYMENT", "WAITING_VERIFICATION", "NEEDS_PELUNASAN"] },
      },
    });

    const isPrivate = (existingPackage as any).tripType === "PRIVATE";

    // REVISI: Untuk OPEN TRIP, tidak bisa edit jika ada pesanan aktif.
    // Untuk PRIVATE TRIP: Paket TETAP BISA DIEDIT meskipun sudah ada pesanan aktif/pembayaran,
    // DENGAN SYARAT: Status publikasi paket TIDAK BISA DIUBAH (harus tetap status saat ini sampai trip selesai).
    if (activeBookingsCount > 0 && !isPrivate) {
      return NextResponse.json(
        { error: "Paket Open Trip tidak bisa diedit karena masih ada pesanan yang berlangsung." },
        { status: 409 }
      );
    }

    // Jika Private Trip memiliki pesanan aktif dan user mencoba mengubah status publikasi paket:
    if (activeBookingsCount > 0 && isPrivate && body.status && body.status !== existingPackage.status) {
      return NextResponse.json(
        { error: "Status Publikasi Paket Private Trip tidak dapat diubah selama masih ada pesanan yang berlangsung. Selesaikan trip terlebih dahulu untuk mengubah status publikasi." },
        { status: 400 }
      );
    }

    const newCapacity = body.capacity ? parseInt(body.capacity) : existingPackage.capacity;
    let quotaLeftToSet = existingPackage.quotaLeft;

    const pricingType = body.pricingType !== undefined ? (body.pricingType === "CUSTOM" ? "CUSTOM" : "FIXED") : (existingPackage as any).pricingType || "FIXED";
    let parsedPrice = body.price ? parseFloat(body.price) : existingPackage.price;
    const formattedTiers: { minPax: number; maxPax: number; price: number }[] = [];

    if (pricingType === "CUSTOM") {
      const rawPriceTiers = body.priceTiers;
      if (!Array.isArray(rawPriceTiers) || rawPriceTiers.length === 0) {
        return NextResponse.json(
          { error: "Untuk metode Harga Custom, wajib menyertakan minimal 1 variasi rentang harga peserta." },
          { status: 400 }
        );
      }

      for (let i = 0; i < rawPriceTiers.length; i++) {
        const t = rawPriceTiers[i];
        const minPax = parseInt(t.minPax);
        const maxPax = parseInt(t.maxPax);
        const tierPrice = parseFloat(t.price);

        if (isNaN(minPax) || isNaN(maxPax) || isNaN(tierPrice)) {
          return NextResponse.json(
            { error: `Data variasi harga baris ke-${i + 1} tidak valid.` },
            { status: 400 }
          );
        }
        if (minPax < 1) {
          return NextResponse.json(
            { error: `Minimal peserta pada baris ke-${i + 1} harus minimal 1 orang.` },
            { status: 400 }
          );
        }
        if (maxPax < minPax) {
          return NextResponse.json(
            { error: `Maksimal peserta (${maxPax}) tidak boleh lebih kecil dari minimal peserta (${minPax}) pada baris ke-${i + 1}.` },
            { status: 400 }
          );
        }
        if (tierPrice <= 0) {
          return NextResponse.json(
            { error: `Harga per orang pada baris ke-${i + 1} harus lebih dari Rp 0.` },
            { status: 400 }
          );
        }
        formattedTiers.push({ minPax, maxPax, price: tierPrice });
      }

      formattedTiers.sort((a, b) => a.minPax - b.minPax);

      for (let i = 0; i < formattedTiers.length - 1; i++) {
        const current = formattedTiers[i];
        const next = formattedTiers[i + 1];
        if (current.maxPax >= next.minPax) {
          return NextResponse.json(
            {
              error: `Rentang peserta tumpang tindih: (${current.minPax}-${current.maxPax} pax) dan (${next.minPax}-${next.maxPax} pax). Setiap rentang peserta harus terpisah dan tidak bertabrakan.`,
            },
            { status: 400 }
          );
        }
      }

      parsedPrice = Math.min(...formattedTiers.map((t) => t.price));
    } else {
      if (isNaN(parsedPrice) || parsedPrice <= 0) {
        return NextResponse.json(
          { error: "Harga paket per orang wajib diisi dengan nominal angka yang valid." },
          { status: 400 }
        );
      }
    }

    // Reset quotaLeft ke penuh HANYA saat reactivate dari COMPLETED ke PUBLISHED
    if (body.status === "PUBLISHED" && existingPackage.status === "COMPLETED") {
      quotaLeftToSet = newCapacity;
    } else if (body.quotaLeft !== undefined) {
      quotaLeftToSet = parseInt(body.quotaLeft);
    } else if (body.capacity && parseInt(body.capacity) !== existingPackage.capacity) {
      const diff = parseInt(body.capacity) - existingPackage.capacity;
      quotaLeftToSet = Math.max(0, (existingPackage.quotaLeft ?? existingPackage.capacity) + diff);
    }

    const updated = await (prisma.package as any).update({
      where: { id },
      data: {
        name: body.name ?? existingPackage.name,
        destination: body.destination ?? existingPackage.destination,
        originCity: body.originCity !== undefined ? (body.originCity || null) : existingPackage.originCity,
        price: parsedPrice,
        pricingType,
        departureDate: body.departureDate ? new Date(body.departureDate) : existingPackage.departureDate,
        bookingDeadline: body.bookingDeadline !== undefined
          ? (body.bookingDeadline
              ? new Date(typeof body.bookingDeadline === "string" && !body.bookingDeadline.includes("T") ? `${body.bookingDeadline}T23:59:59.999Z` : body.bookingDeadline)
              : null)
          : existingPackage.bookingDeadline,
        durationDays: body.durationDays ? parseInt(body.durationDays) : existingPackage.durationDays,
        vehicle: body.vehicle ?? existingPackage.vehicle,
        facilities: body.facilities ? (typeof body.facilities === "string" ? body.facilities : JSON.stringify(body.facilities)) : existingPackage.facilities,
        accommodation: body.accommodation ?? existingPackage.accommodation,
        capacity: newCapacity,
        quotaLeft: quotaLeftToSet,
        description: body.description ?? existingPackage.description,
        coverImage: body.coverImage ?? existingPackage.coverImage,
        checkpointRoute: body.checkpointRoute !== undefined
          ? (Array.isArray(body.checkpointRoute) && body.checkpointRoute.length > 0 ? JSON.stringify(body.checkpointRoute) : null)
          : existingPackage.checkpointRoute,
        dpPercentage: body.dpPercentage !== undefined ? (parseInt(body.dpPercentage) || 0) : existingPackage.dpPercentage,
        category: body.category ?? existingPackage.category,
        tripType: body.tripType ?? (existingPackage as any).tripType ?? "OPEN",
        dailyQuota: body.tripType === "PRIVATE" ? (parseInt(body.dailyQuota) || null) : null,
        availableDays: body.availableDays ?? (existingPackage as any).availableDays ?? "ALL_DAYS",
        status: body.status ?? existingPackage.status,
      },
    });

    // If reactivating to PUBLISHED from COMPLETED, ensure a fresh scheduled trip is available for the new departureDate
    if (body.status === "PUBLISHED" && existingPackage.status === "COMPLETED") {
      try {
        const activeTrip = await prisma.trip.findFirst({
          where: { packageId: id, status: { in: ["SCHEDULED", "ONGOING"] } },
        });
        if (!activeTrip) {
          const depDate = body.departureDate ? new Date(body.departureDate) : existingPackage.departureDate;
          const newTrip = await prisma.trip.create({
            data: {
              packageId: id,
              scheduleDate: depDate,
              destination: body.destination ?? existingPackage.destination,
              vehicle: body.vehicle ?? existingPackage.vehicle,
              operationalNotes: `Perjalanan rombongan: ${body.name ?? existingPackage.name}`,
              status: "SCHEDULED",
            },
          });
          await prisma.tripRoom.create({
            data: {
              tripId: newTrip.id,
              title: `Trip Room: ${body.name ?? existingPackage.name}`,
              updates: {
                create: {
                  userId: session.userId,
                  category: "ANNOUNCEMENT",
                  content: "Jadwal perjalanan baru telah diaktifkan kembali oleh pihak travel.",
                },
              },
            },
          });
        }
      } catch (tripErr) {
        console.warn("Init trip on reactivate warning:", tripErr);
      }
    }

    if (pricingType === "CUSTOM") {
      await prisma.packagePriceTier.deleteMany({ where: { packageId: id } });
      await prisma.packagePriceTier.createMany({
        data: formattedTiers.map((t) => ({
          packageId: id,
          minPax: t.minPax,
          maxPax: t.maxPax,
          price: t.price,
        })),
      });
    } else {
      await prisma.packagePriceTier.deleteMany({ where: { packageId: id } });
    }

    const finalUpdated = await prisma.package.findUnique({
      where: { id },
      include: { priceTiers: { orderBy: { minPax: "asc" } } },
    });

    return NextResponse.json({ success: true, package: finalUpdated || updated });
  } catch (error) {
    console.error("Update package error:", error);
    return NextResponse.json(
      { error: "Gagal memperbarui paket wisata." },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session || (session.role !== "TRAVEL" && session.role !== "ADMIN")) {
      return NextResponse.json(
        { error: "Akses ditolak." },
        { status: 403 }
      );
    }

    const { id } = await params;
    const body = await request.json();

    const existingPackage = await prisma.package.findUnique({
      where: { id },
    });

    if (!existingPackage) {
      return NextResponse.json(
        { error: "Paket tidak ditemukan." },
        { status: 404 }
      );
    }

    if (session.role === "TRAVEL" && existingPackage.travelId !== session.travelId) {
      return NextResponse.json(
        { error: "Anda tidak memiliki izin mengubah paket ini." },
        { status: 403 }
      );
    }

    let quotaLeftUpdate = body.quotaLeft !== undefined ? parseInt(body.quotaLeft) : undefined;
    // Reset quotaLeft ke penuh HANYA saat reactivate dari COMPLETED ke PUBLISHED
    if (body.status === "PUBLISHED" && existingPackage.status === "COMPLETED" && quotaLeftUpdate === undefined) {
      quotaLeftUpdate = existingPackage.capacity;
    }

    const updated = await (prisma.package as any).update({
      where: { id },
      data: {
        ...(body.status !== undefined && { status: body.status }),
        ...(body.name !== undefined && { name: body.name }),
        ...(body.price !== undefined && { price: parseFloat(body.price) }),
        ...(quotaLeftUpdate !== undefined && { quotaLeft: quotaLeftUpdate }),
      },
    });

    // If reactivating to PUBLISHED from COMPLETED via toggle, ensure scheduled trip exists
    if (body.status === "PUBLISHED" && existingPackage.status === "COMPLETED") {
      try {
        const activeTrip = await prisma.trip.findFirst({
          where: { packageId: id, status: { in: ["SCHEDULED", "ONGOING"] } },
        });
        if (!activeTrip) {
          const newTrip = await prisma.trip.create({
            data: {
              packageId: id,
              scheduleDate: existingPackage.departureDate,
              destination: existingPackage.destination,
              vehicle: existingPackage.vehicle,
              operationalNotes: `Perjalanan rombongan: ${existingPackage.name}`,
              status: "SCHEDULED",
            },
          });
          await prisma.tripRoom.create({
            data: {
              tripId: newTrip.id,
              title: `Trip Room: ${existingPackage.name}`,
              updates: {
                create: {
                  userId: session.userId,
                  category: "ANNOUNCEMENT",
                  content: "Jadwal perjalanan baru telah diaktifkan kembali oleh pihak travel.",
                },
              },
            },
          });
        }
      } catch (tripErr) {
        console.warn("Init trip on toggle reactivate warning:", tripErr);
      }
    }

    return NextResponse.json({ success: true, package: updated });
  } catch (error) {
    console.error("Patch package error:", error);
    return NextResponse.json(
      { error: "Gagal memperbarui status paket." },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session || (session.role !== "TRAVEL" && session.role !== "ADMIN")) {
      return NextResponse.json(
        { error: "Akses ditolak." },
        { status: 403 }
      );
    }

    const { id } = await params;
    const existingPackage = await prisma.package.findUnique({ where: { id } });

    if (!existingPackage) {
      return NextResponse.json(
        { error: "Paket tidak ditemukan." },
        { status: 404 }
      );
    }

    if (session.role === "TRAVEL" && existingPackage.travelId !== session.travelId) {
      return NextResponse.json(
        { error: "Anda tidak memiliki izin menghapus paket ini." },
        { status: 403 }
      );
    }

    // Cek apakah ada pesanan aktif yang masih berlangsung
    const activeBookingsCount = await prisma.booking.count({
      where: {
        packageId: id,
        status: { in: ["CONFIRMED", "PAID", "DP_PAID", "WAITING_PAYMENT", "WAITING_DP_PAYMENT"] },
      },
    });
    if (activeBookingsCount > 0) {
      return NextResponse.json(
        { error: "Paket tidak bisa dihapus karena masih ada pesanan yang berlangsung." },
        { status: 409 }
      );
    }

    await prisma.package.delete({ where: { id } });
    return NextResponse.json({ success: true, message: "Paket berhasil dihapus." });
  } catch (error) {
    console.error("Delete package error:", error);
    return NextResponse.json(
      { error: "Gagal menghapus paket wisata." },
      { status: 500 }
    );
  }
}
