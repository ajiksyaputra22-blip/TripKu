import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { VERIFIED_BOOKING_STATUSES } from "@/lib/utils";
import { completeFinishedTrips } from "@/lib/trip-completion";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search");
    const destination = searchParams.get("destination");
    const minPrice = searchParams.get("minPrice");
    const maxPrice = searchParams.get("maxPrice");
    const duration = searchParams.get("duration");
    const travelId = searchParams.get("travelId");
    const originCity = searchParams.get("originCity");
    const province = searchParams.get("province");
    const category = searchParams.get("category");
    const status = searchParams.get("status") || "PUBLISHED";
    const myOnly = searchParams.get("myOnly") === "true";
    const includeBookings = searchParams.get("includeBookings") === "true";

    // REQ-3.1: Auto-deactivate packages past their bookingDeadline (or H-1 if not set)
    // HANYA UNTUK OPEN TRIP. Private trip tidak pernah dinonaktifkan secara otomatis berdasarkan jadwal/batas waktu.
    const now = new Date();
    try {
      // Packages with explicit bookingDeadline (deactivate if now has passed the deadline) - HANYA OPEN TRIP
      await (prisma.package as any).updateMany({
        where: {
          status: "PUBLISHED",
          tripType: { not: "PRIVATE" },
          bookingDeadline: { lte: now },
        },
        data: { status: "INACTIVE" },
      });
      // Packages without bookingDeadline: use H-1 from departureDate - HANYA OPEN TRIP
      const cutoffDate = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000);
      await (prisma.package as any).updateMany({
        where: {
          status: "PUBLISHED",
          tripType: { not: "PRIVATE" },
          bookingDeadline: null,
          departureDate: { lte: cutoffDate },
        },
        data: { status: "INACTIVE" },
      });
    } catch (e) {
      console.warn("Auto-deactivate expired packages warning:", e);
    }

    await completeFinishedTrips();

    const whereClause: any = {};

    if (status !== "ALL") {
      whereClause.status = status;
    }

    let session = null;
    try {
      session = await getSession();
    } catch {
      session = null;
    }

    if (myOnly || (session?.role === "TRAVEL" && status === "ALL")) {
      let myTravelId = session?.travelId;
      if (!myTravelId && session?.userId) {
        const tr = await prisma.travel.findUnique({
          where: { userId: session.userId },
          select: { id: true },
        });
        myTravelId = tr?.id;
      }

      if (!myTravelId) {
        // Travel profile not created yet or clean new account: return 0 packages
        return NextResponse.json({ packages: [] });
      }

      whereClause.travelId = myTravelId;
    } else if (travelId) {
      whereClause.travelId = travelId;
    }

    const andConditions: any[] = [];

    // Filter Kata Kunci (search input)
    if (search && search.trim() !== "") {
      const s = search.trim();
      andConditions.push({
        OR: [
          { name: { contains: s, mode: "insensitive" } },
          { destination: { contains: s, mode: "insensitive" } },
          { description: { contains: s, mode: "insensitive" } },
          { originCity: { contains: s, mode: "insensitive" } },
          { province: { contains: s, mode: "insensitive" } },
          { travel: { businessName: { contains: s, mode: "insensitive" } } },
        ],
      });
    }

    // Filter Destinasi (opsional dari paket terdaftar atau ketik manual)
    if (destination && destination !== "ALL" && destination.trim() !== "") {
      whereClause.destination = {
        contains: destination.trim(),
        mode: "insensitive",
      };
    }

    // Filter Provinsi / Kota Asal (opsional semua provinsi atau ketik manual)
    const activeProvince = province || originCity;
    if (activeProvince && activeProvince !== "ALL" && activeProvince.trim() !== "") {
      const provTerm = activeProvince.trim();
      andConditions.push({
        OR: [
          { province: { contains: provTerm, mode: "insensitive" } },
          { originCity: { contains: provTerm, mode: "insensitive" } },
          { destination: { contains: provTerm, mode: "insensitive" } },
        ],
      });
    }

    // Filter Kategori Wisata (opsional atau ketik manual)
    if (category && category !== "ALL" && category.trim() !== "") {
      const catTerm = category.trim();
      andConditions.push({
        OR: [
          { category: { equals: catTerm, mode: "insensitive" } },
          { category: { contains: catTerm.replace(/\s+/g, "_"), mode: "insensitive" } },
          { category: { contains: catTerm.replace(/_/g, " "), mode: "insensitive" } },
          { category: { contains: catTerm, mode: "insensitive" } },
        ],
      });
    }

    // Filter Durasi Wisata (opsional atau ketik manual angka/hari)
    if (duration && duration !== "ALL" && duration.trim() !== "") {
      const numMatch = duration.match(/\d+/);
      if (numMatch) {
        const days = parseInt(numMatch[0]);
        if (days >= 4 && (duration.includes("+") || duration.toLowerCase().includes("lebih"))) {
          whereClause.durationDays = { gte: 4 };
        } else {
          whereClause.durationDays = days;
        }
      }
    }

    // Price Filter
    if (minPrice || maxPrice) {
      whereClause.price = {};
      if (minPrice) whereClause.price.gte = parseFloat(minPrice);
      if (maxPrice) whereClause.price.lte = parseFloat(maxPrice);
    }

    if (andConditions.length > 0) {
      whereClause.AND = andConditions;
    }

    const packages = await prisma.package.findMany({
      where: whereClause,
      include: {
        travel: {
          select: {
            id: true,
            businessName: true,
            logoUrl: true,
            bankName: true,
            bankAccount: true,
            bankHolder: true,
            verificationStatus: true,
          },
        },
        trips: {
          select: {
            id: true,
            status: true,
            reviews: {
              select: {
                rating: true,
              },
            },
          },
        },
        bookings: {
          where: {
            status: { in: [...VERIFIED_BOOKING_STATUSES] },
          },
          select: {
            id: true,
            status: true,
            participantCount: true,
          },
        },
        priceTiers: {
          orderBy: { minPax: "asc" },
        },
        _count: { select: { bookings: true } },
      },
      orderBy: [
        { bookings: { _count: "desc" } },
        { createdAt: "desc" },
      ],
    });

    const enrichedPackages = packages.map((pkg) => {
      const allReviews = pkg.trips?.flatMap((t) => t.reviews) || [];
      const reviewCount = allReviews.length;
      const avgRating = reviewCount > 0
        ? parseFloat((allReviews.reduce((sum, r) => sum + r.rating, 0) / reviewCount).toFixed(1))
        : 5.0;

      // Total keseluruhan orang yang memesan trip ini (kumulatif seluruh batch/riwayat)
      const totalBookedPax = pkg.bookings.reduce((sum, b) => sum + (b.participantCount || 1), 0);

      const { trips, bookings, ...rest } = pkg;
      return {
        ...rest,
        rating: avgRating,
        reviewCount,
        totalBookedPax,
        totalBookings: totalBookedPax,
        // Sertakan data bookings (dengan status) jika diminta, untuk cek pesanan aktif
        ...(includeBookings && {
          bookings: bookings.map((b: any) => ({ id: b.id, status: b.status, participantCount: b.participantCount })),
        }),
      };
    });

    // Urutkan dari yang paling banyak dipesan ke yang paling sedikit (Best Seller & Rekomendasi)
    enrichedPackages.sort((a, b) => {
      const bBooked = (b.totalBookedPax || 0) - (a.totalBookedPax || 0);
      if (bBooked !== 0) return bBooked;
      const bBookings = (b._count?.bookings || 0) - (a._count?.bookings || 0);
      if (bBookings !== 0) return bBookings;
      const bReviews = (b.reviewCount || 0) - (a.reviewCount || 0);
      if (bReviews !== 0) return bReviews;
      const bRating = (b.rating || 0) - (a.rating || 0);
      if (bRating !== 0) return bRating;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    // Ambil daftar seluruh destinasi unik dari paket yang sudah terdaftar di database
    const destRecords = await prisma.package.findMany({
      select: { destination: true },
      distinct: ["destination"],
      orderBy: { destination: "asc" },
    });
    const availableDestinations = Array.from(
      new Set(destRecords.map((d) => d.destination?.trim()).filter(Boolean) as string[])
    );

    return NextResponse.json({
      packages: enrichedPackages,
      destinations: availableDestinations,
    });
  } catch (error) {
    console.error("Fetch packages error:", error);
    return NextResponse.json(
      { error: "Gagal mengambil daftar paket wisata." },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    let session = null;
    try {
      session = await getSession();
    } catch {
      session = null;
    }
    if (!session || (session.role !== "TRAVEL" && session.role !== "ADMIN")) {
      return NextResponse.json(
        { error: "Hanya agen Travel yang diizinkan membuat paket wisata." },
        { status: 403 }
      );
    }

    const body = await request.json();
    const {
      name,
      destination,
      originCity,
      province,
      price,
      pricingType: rawPricingType,
      priceTiers: rawPriceTiers,
      tripType: rawTripType,
      dailyQuota: rawDailyQuota,
      availableDays: rawAvailableDays,
      departureDate,
      bookingDeadline,
      durationDays,
      vehicle,
      facilities,
      accommodation,
      capacity,
      description,
      coverImage,
      gallery,
      checkpointRoute,
      dpPercentage,
      category,
    } = body;

    const pricingType = rawPricingType === "CUSTOM" ? "CUSTOM" : "FIXED";
    const tripType = rawTripType === "PRIVATE" ? "PRIVATE" : "OPEN";
    const dailyQuota = tripType === "PRIVATE" ? (parseInt(rawDailyQuota) || null) : null;
    const availableDays = tripType === "PRIVATE" ? (["ALL_DAYS", "WEEKDAY", "WEEKEND"].includes(rawAvailableDays) ? rawAvailableDays : "ALL_DAYS") : "ALL_DAYS";
    let parsedPrice = parseFloat(price || "0");
    const formattedTiers: { minPax: number; maxPax: number; price: number }[] = [];

    if (pricingType === "CUSTOM") {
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

      // Sort by minPax ascending
      formattedTiers.sort((a, b) => a.minPax - b.minPax);

      // Validate NO overlapping ranges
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

      // Base price for custom pricing is the minimum price among tiers (Mulai dari)
      parsedPrice = Math.min(...formattedTiers.map((t) => t.price));
    } else {
      if (isNaN(parsedPrice) || parsedPrice <= 0) {
        return NextResponse.json(
          { error: "Harga paket per orang wajib diisi dengan nominal angka yang valid." },
          { status: 400 }
        );
      }
    }

    if (!name || !destination || !capacity || !description) {
      return NextResponse.json(
        { error: "Nama, destinasi, kapasitas, dan deskripsi wajib diisi." },
        { status: 400 }
      );
    }

    // Determine travelId strictly for this travel agency
    let targetTravelId = session.travelId;
    if (!targetTravelId && session.userId) {
      const tr = await prisma.travel.findUnique({
        where: { userId: session.userId },
        select: { id: true },
      });
      targetTravelId = tr?.id;
    }

    if (!targetTravelId && session.role === "TRAVEL") {
      const userRec = await prisma.user.findUnique({ where: { id: session.userId } });
      const newTr = await prisma.travel.create({
        data: {
          userId: session.userId,
          businessName: userRec?.name ? `Travel ${userRec.name}` : "Mitra Travel",
          verificationStatus: "PENDING",
        },
      });
      targetTravelId = newTr.id;
    } else if (!targetTravelId && session.role === "ADMIN") {
      const firstTravel = await prisma.travel.findFirst();
      targetTravelId = firstTravel?.id;
    }

    if (!targetTravelId) {
      return NextResponse.json(
        { error: "Profil Travel tidak ditemukan untuk akun ini." },
        { status: 400 }
      );
    }

    // Create unique slug
    const slugBase = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)+/g, "");
    const slug = `${slugBase}-${Date.now().toString().slice(-4)}`;

    const facilitiesString = Array.isArray(facilities)
      ? JSON.stringify(facilities)
      : typeof facilities === "string"
      ? facilities
      : JSON.stringify(["Transportasi", "Tiket Wisata"]);

    const newPackage = await (prisma.package as any).create({
      data: {
        travelId: targetTravelId,
        name,
        slug,
        destination,
        originCity: originCity || null,
        province: province || "Indonesia",
        price: parsedPrice,
        pricingType,
        tripType,
        dailyQuota,
        availableDays,
        ...(pricingType === "CUSTOM" && formattedTiers.length > 0
          ? {
              priceTiers: {
                create: formattedTiers.map((t) => ({
                  minPax: t.minPax,
                  maxPax: t.maxPax,
                  price: t.price,
                })),
              },
            }
          : {}),
        departureDate: departureDate ? new Date(departureDate) : new Date(Date.now() + 7 * 86400000),
        bookingDeadline: bookingDeadline
          ? new Date(bookingDeadline.includes("T") ? bookingDeadline : `${bookingDeadline}T23:59:59.999Z`)
          : null,
        durationDays: parseInt(durationDays) || 1,
        vehicle: vehicle || "HiAce Commuter / Bus Pariwisata",
        facilities: facilitiesString,
        accommodation: accommodation || "Hotel / Penginapan",
        capacity: parseInt(capacity),
        quotaLeft: parseInt(capacity),
        description,
        coverImage: coverImage || "https://images.unsplash.com/photo-1518548419970-58e3b4079ab2?w=800",
        gallery: gallery ? JSON.stringify(gallery) : null,
        checkpointRoute: checkpointRoute ? JSON.stringify(checkpointRoute) : null,
        dpPercentage: parseInt(dpPercentage) || 0,
        category: category || "WISATA_ALAM",
        status: "PUBLISHED",
      },
    });

    return NextResponse.json({ success: true, package: newPackage });
  } catch (error) {
    console.error("Create package error:", error);
    return NextResponse.json(
      { error: "Gagal membuat paket wisata baru." },
      { status: 500 }
    );
  }
}
