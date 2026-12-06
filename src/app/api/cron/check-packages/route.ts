import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { completeFinishedTrips } from "@/lib/trip-completion";

export async function GET() {
  try {
    // REQ-3.1: Batas waktu pemesanan otomatis menonaktifkan paket (bookingDeadline atau minimal H-1)
    const now = new Date();
    const cutoffDate = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000);

    // 1. Matikan paket OPEN TRIP dengan explicit bookingDeadline yang sudah terlewati
    const resDeadline = await (prisma.package as any).updateMany({
      where: {
        status: "PUBLISHED",
        tripType: { not: "PRIVATE" },
        bookingDeadline: { lte: now },
      },
      data: {
        status: "INACTIVE",
      },
    });

    // 2. Matikan paket OPEN TRIP tanpa bookingDeadline yang sudah melewati batas H-1 keberangkatan
    const resFallback = await (prisma.package as any).updateMany({
      where: {
        status: "PUBLISHED",
        tripType: { not: "PRIVATE" },
        bookingDeadline: null,
        departureDate: { lte: cutoffDate },
      },
      data: {
        status: "INACTIVE",
      },
    });

    // 3. Selesaikan otomatis perjalanan & paket yang sudah melewati tanggal selesai
    const completedTripsCount = await completeFinishedTrips();

    return NextResponse.json({
      success: true,
      message: `Berhasil memeriksa paket lewat batas waktu dan menyelesaikan perjalanan selesai jadwal.`,
      deactivatedCount: resDeadline.count + resFallback.count,
      completedTripsCount,
    });
  } catch (error) {
    console.error("Cron check packages error:", error);
    return NextResponse.json(
      { error: "Gagal menjalankan scheduled check paket." },
      { status: 500 }
    );
  }
}

export async function POST() {
  return GET();
}
