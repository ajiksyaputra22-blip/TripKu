import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { formatDate, isTripDepartureReached } from "@/lib/utils";

// POST: Guide / Travel / Admin manages attendance (departure/return) for participants
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session || (session.role !== "GUIDE" && session.role !== "TRAVEL" && session.role !== "ADMIN")) {
      return NextResponse.json({ error: "Akses ditolak." }, { status: 403 });
    }

    const { id: tripId } = await params;
    const body = await request.json();
    const { attendances, type } = body;
    // attendances: [{ customerId, participantName, isPresent, note }]
    // type: "DEPARTURE" | "RETURN"

    if (!attendances || !Array.isArray(attendances) || !type) {
      return NextResponse.json({ error: "Data absensi tidak lengkap." }, { status: 400 });
    }

    // Date guard: absensi hanya dapat diakses mulai pada hari keberangkatan (untuk GUIDE maupun TRAVEL)
    const tripRecord = await prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        scheduleDate: true,
        booking: { select: { customerId: true } },
      },
    });

    if (session.role !== "ADMIN" && tripRecord?.scheduleDate && !isTripDepartureReached(tripRecord.scheduleDate)) {
      return NextResponse.json(
        {
          error: `Absensi ${type === "DEPARTURE" ? "keberangkatan" : "kepulangan"} hanya dapat dilakukan mulai pada hari keberangkatan (${formatDate(tripRecord.scheduleDate)}).`,
        },
        { status: 400 }
      );
    }

    const bookingCustomerId = tripRecord?.booking?.customerId || session.userId;

    // Upsert attendance records per participant (using participantName as unique key)
    const results = [];
    for (const att of attendances) {
      const participantName: string = att.participantName || "Peserta";
      const customerId: string = att.customerId || bookingCustomerId;

      const record = await (prisma.tripAttendance as any).upsert({
        where: {
          tripId_participantName_type: {
            tripId,
            participantName,
            type,
          },
        },
        create: {
          tripId,
          customerId,
          participantName,
          recordedBy: session.userId,
          type,
          isPresent: att.isPresent ?? true,
          note: att.note || null,
        },
        update: {
          customerId,
          isPresent: att.isPresent ?? true,
          note: att.note || null,
          recordedBy: session.userId,
          recordedAt: new Date(),
        },
      });
      results.push(record);
    }

    // Update attendance flag on Trip
    if (type === "DEPARTURE") {
      await prisma.trip.update({
        where: { id: tripId },
        data: { departureAttendanceDone: true },
      });
    } else if (type === "RETURN") {
      await prisma.trip.update({
        where: { id: tripId },
        data: { returnAttendanceDone: true },
      });
    }

    return NextResponse.json({
      success: true,
      attendances: results,
      departureAttendanceDone: type === "DEPARTURE",
    });
  } catch (error) {
    console.error("Attendance error:", error);
    return NextResponse.json({ error: "Gagal menyimpan absensi." }, { status: 500 });
  }
}

// GET: Get attendance for a trip
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Tidak terautentikasi." }, { status: 401 });
    }

    const { id: tripId } = await params;
    const { searchParams } = new URL(request.url);
    const type = searchParams.get("type");

    const attendances = await (prisma.tripAttendance as any).findMany({
      where: {
        tripId,
        ...(type ? { type } : {}),
      },
      orderBy: { recordedAt: "asc" },
    });

    return NextResponse.json({ attendances });
  } catch (error) {
    console.error("Get attendance error:", error);
    return NextResponse.json({ error: "Gagal mengambil data absensi." }, { status: 500 });
  }
}
