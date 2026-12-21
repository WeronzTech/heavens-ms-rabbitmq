import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import moment from "moment";
import dotenv from "dotenv";

dotenv.config();

const IST_OFFSET = "+05:30";

const normalizeName = (name) =>
  String(name || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

const parseMonthStr = (raw) => {
  const m = moment(String(raw || "").trim(), ["MMMM YYYY", "MMM YYYY", "YYYY-MM"], true);
  return m.isValid() ? m.format("YYYY-MM") : null;
};

const csvEscape = (val) => {
  const str = val === null || val === undefined ? "" : String(val);
  return `"${str.replace(/"/g, '""')}"`;
};

const userSchema = new mongoose.Schema(
  {
    userId: String,
    userType: String,
    rentType: String,
    name: String,
    contact: String,
    isVacated: { type: Boolean, default: false },
    paymentStatus: String,
    stayDetails: {
      propertyName: String,
      roomNumber: String,
      monthlyRent: Number,
      joinDate: Date,
    },
    financialDetails: {
      monthlyRent: { type: Number, default: 0 },
      pendingRent: { type: Number, default: 0 },
      pendingAmount: { type: Number, default: 0 },
      accountBalance: { type: Number, default: 0 },
      advanceBalance: { type: Number, default: 0 },
      nextDueDate: Date,
      clearedTillMonth: String,
    },
    serviceHistory: Array,
  },
  { collection: "users", strict: false },
);

const paymentSchema = new mongoose.Schema(
  {
    name: String,
    rentType: String,
    userType: String,
    contact: String,
    amount: { type: Number, default: 0 },
    waveOffAmount: { type: Number, default: 0 },
    referralAmountUsed: { type: Number, default: 0 },
    paymentMethod: String,
    paymentDate: Date,
    status: String,
    paymentForMonths: [String],
    fullyClearedRentMonths: [String],
    userId: mongoose.Schema.Types.ObjectId,
  },
  { collection: "payments", strict: false },
);

const depositSchema = new mongoose.Schema(
  {
    userId: mongoose.Schema.Types.ObjectId,
    amountPaid: { type: Number, default: 0 },
    paymentDate: Date,
    receiptNumber: String,
    isRefund: { type: Boolean, default: false },
  },
  { collection: "deposits", strict: false },
);

/**
 * Counts billable calendar months from joinDate's month to referenceDate's month (inclusive)
 * in IST (+05:30), reflecting 1st-of-month fee collection + joining month rent.
 *
 * @param {Date|string} joinDate
 * @param {moment.Moment} referenceMomentIst
 * @returns {{ monthsDue: number, joinMonthStr: string, currentMonthStr: string }}
 */
export function calculateBillableMonths(joinDate, referenceMomentIst) {
  const joinMonth = moment(joinDate).utcOffset(IST_OFFSET).startOf("month");
  const currentMonth = referenceMomentIst.clone().startOf("month");

  if (!joinMonth.isValid()) {
    return { monthsDue: 0, joinMonthStr: "", currentMonthStr: currentMonth.format("YYYY-MM") };
  }

  const monthsDue = joinMonth.isAfter(currentMonth, "month")
    ? 0
    : (currentMonth.year() - joinMonth.year()) * 12 +
      (currentMonth.month() - joinMonth.month()) +
      1;

  return {
    monthsDue,
    joinMonthStr: joinMonth.format("YYYY-MM"),
    currentMonthStr: currentMonth.format("YYYY-MM"),
  };
}

/**
 * Cross-checks all non-vacated monthly users' financialDetails (pendingRent, monthlyRent,
 * clearedTillMonth) against Payments matched by user name (with userId cross-check).
 *
 * @param {Object} [options]
 * @param {boolean} [options.dryRun=true] - true = read-only audit; false = apply fixes to DB
 * @param {string} [options.userNameFilter] - Optional exact/partial user name filter
 * @param {string} [options.asOfDate] - Optional YYYY-MM-DD override for reference date
 * @param {boolean} [options.includeRejoined=false] - Allow live updates for users with serviceHistory
 * @param {boolean} [options.writeReports=true] - Write CSV and JSON audit files
 * @param {string} [options.outDir] - Directory for generated reports
 * @returns {Promise<Object>} Audit summary and list of users with wrong data
 */
export async function auditAndFixUserFinancials({
  dryRun = true,
  userNameFilter = null,
  asOfDate = null,
  includeRejoined = false,
  writeReports = true,
  outDir = path.resolve("audit-reports"),
} = {}) {
  const USER_MONGO_URI = process.env.USER_MONGO_URI;
  const ACCOUNTS_MONGO_URI = process.env.ACCOUNTS_MONGO_URI;

  if (!USER_MONGO_URI || !ACCOUNTS_MONGO_URI) {
    throw new Error("USER_MONGO_URI and ACCOUNTS_MONGO_URI must be set in .env");
  }

  const referenceMoment = asOfDate
    ? moment(asOfDate, "YYYY-MM-DD").utcOffset(IST_OFFSET).startOf("day")
    : moment().utcOffset(IST_OFFSET).startOf("day");

  if (!referenceMoment.isValid()) {
    throw new Error(`Invalid asOfDate "${asOfDate}". Expected YYYY-MM-DD.`);
  }

  let userConn;
  let accountsConn;

  try {
    [userConn, accountsConn] = await Promise.all([
      mongoose.createConnection(USER_MONGO_URI).asPromise(),
      mongoose.createConnection(ACCOUNTS_MONGO_URI).asPromise(),
    ]);

    const User = userConn.model("User", userSchema);
    const Payments = accountsConn.model("Payments", paymentSchema);
    const Deposits = accountsConn.model("Deposits", depositSchema);

    // 1. Fetch all non-vacated users (needed in full so duplicate-name detection is accurate)
    const allNonVacatedUsers = await User.find({ isVacated: { $ne: true } }).lean();
    const allUsersNameCount = new Map();
    for (const u of allNonVacatedUsers) {
      const key = normalizeName(u.name);
      if (key) allUsersNameCount.set(key, (allUsersNameCount.get(key) || 0) + 1);
    }

    const targetUsers = userNameFilter
      ? allNonVacatedUsers.filter((u) =>
          normalizeName(u.name).includes(normalizeName(userNameFilter)),
        )
      : allNonVacatedUsers;

    // 2. Fetch ALL recorded payments (do NOT filter status: "Paid", because
    //    waveOffRent sets status: "Pending" when dueAmount > 0 and addFeePayment defaults to "Pending")
    //    Also fetch migrated deposit records (RCP-MIG-*) because accountMigrate.js originally copied
    //    legacy deposit rows into `payments` before depositTransfer.js copied them into `deposits`.
    const [allPayments, allMigratedDeposits] = await Promise.all([
      Payments.find({}).lean(),
      Deposits.find({
        isRefund: { $ne: true },
        receiptNumber: { $regex: /^RCP-MIG-/ },
      }).lean(),
    ]);

    const migratedDepositsByUserId = new Map();
    for (const d of allMigratedDeposits) {
      if (!d.userId) continue;
      const key = d.userId.toString();
      if (!migratedDepositsByUserId.has(key)) migratedDepositsByUserId.set(key, []);
      migratedDepositsByUserId.get(key).push(d);
    }

    const paymentsByName = new Map();
    const paymentsByUserId = new Map();

    for (const p of allPayments) {
      const nameKey = normalizeName(p.name);
      if (nameKey) {
        if (!paymentsByName.has(nameKey)) paymentsByName.set(nameKey, []);
        paymentsByName.get(nameKey).push(p);
      }
      if (p.userId) {
        const idKey = p.userId.toString();
        if (!paymentsByUserId.has(idKey)) paymentsByUserId.set(idKey, []);
        paymentsByUserId.get(idKey).push(p);
      }
    }

    const wrongUsers = [];
    const matchedUsers = [];
    const skippedUsers = [];

    let totalGrossRentAll = 0;
    let totalWaveOffAll = 0;
    let totalRentToCollectAll = 0;
    let totalCollectedAll = 0;
    let totalCalculatedPendingAll = 0;
    let totalDbPendingAll = 0;
    let updatedCount = 0;

    for (const user of targetUsers) {
      if (!/^monthly$/i.test(user.rentType || "")) {
        skippedUsers.push({
          _id: user._id.toString(),
          userId: user.userId || "",
          name: user.name || "",
          reason: `Non-monthly rentType (${user.rentType || "unset"})`,
        });
        continue;
      }

      const finMonthlyRent = Number(user.financialDetails?.monthlyRent || 0);
      const stayMonthlyRent = Number(user.stayDetails?.monthlyRent || 0);
      const monthlyRent = finMonthlyRent || stayMonthlyRent;
      const joinDate = user.stayDetails?.joinDate;

      if (!joinDate || isNaN(new Date(joinDate).getTime())) {
        skippedUsers.push({
          _id: user._id.toString(),
          userId: user.userId || "",
          name: user.name || "",
          reason: "Missing or invalid stayDetails.joinDate",
        });
        continue;
      }

      if (monthlyRent <= 0) {
        skippedUsers.push({
          _id: user._id.toString(),
          userId: user.userId || "",
          name: user.name || "",
          reason: "monthlyRent is 0 or missing",
        });
        continue;
      }

      const normName = normalizeName(user.name);
      const duplicateNameCount = normName ? allUsersNameCount.get(normName) || 0 : 0;
      const nameMatchedPayments = normName ? paymentsByName.get(normName) || [] : [];
      const idMatchedPayments = paymentsByUserId.get(user._id.toString()) || [];

      const hasDuplicateName = duplicateNameCount > 1;
      const nameHasOtherUserIds = nameMatchedPayments.some(
        (p) => p.userId && p.userId.toString() !== user._id.toString(),
      );

      // Combine name-matched and userId-matched payments (deduplicated by _id) unless
      // duplicate user names exist across distinct users, in which case fall back to userId only.
      let selectedPayments;
      if (hasDuplicateName || nameHasOtherUserIds) {
        selectedPayments = idMatchedPayments;
      } else {
        const mergedMap = new Map();
        for (const p of nameMatchedPayments) {
          mergedMap.set(p._id.toString(), p);
        }
        for (const p of idMatchedPayments) {
          mergedMap.set(p._id.toString(), p);
        }
        selectedPayments = Array.from(mergedMap.values());
      }

      // Exclude 1-to-1 migrated deposit duplicates (RCP-MIG-*) that exist in both `deposits`
      // and `payments` (zero rent months, zero wave-off, same amount and same payment date).
      const userMigratedDeposits =
        migratedDepositsByUserId.get(user._id.toString()) || [];
      const excludedDepositPaymentIds = new Set();
      let excludedMigratedDepositAmount = 0;

      for (const dep of userMigratedDeposits) {
        const depAmount = Number(dep.amountPaid || 0);
        const depTime = dep.paymentDate ? new Date(dep.paymentDate).getTime() : NaN;
        if (depAmount <= 0 || Number.isNaN(depTime)) continue;

        const dupPayment = selectedPayments.find((p) => {
          const pId = p._id.toString();
          if (excludedDepositPaymentIds.has(pId)) return false;
          const noRentMonths =
            (!Array.isArray(p.paymentForMonths) || p.paymentForMonths.length === 0) &&
            (!Array.isArray(p.fullyClearedRentMonths) ||
              p.fullyClearedRentMonths.length === 0);
          const sameAmount =
            Number(p.amount || 0) === depAmount &&
            Number(p.waveOffAmount || 0) === 0;
          const pTime = p.paymentDate ? new Date(p.paymentDate).getTime() : NaN;
          const sameDate =
            !Number.isNaN(pTime) && Math.abs(pTime - depTime) <= 24 * 3600 * 1000;
          return noRentMonths && sameAmount && sameDate;
        });

        if (dupPayment) {
          excludedDepositPaymentIds.add(dupPayment._id.toString());
          excludedMigratedDepositAmount += Number(dupPayment.amount || 0);
        }
      }

      const hasServiceHistory =
        Array.isArray(user.serviceHistory) && user.serviceHistory.length > 0;
      const joinTime = new Date(joinDate).getTime();
      const { joinMonthStr, currentMonthStr } = calculateBillableMonths(
        joinDate,
        referenceMoment,
      );

      // For rejoined users, keep only payments belonging to the current stay (>= joinMonthStr)
      let rentPayments = selectedPayments.filter(
        (p) => !excludedDepositPaymentIds.has(p._id.toString()),
      );
      if (hasServiceHistory) {
        rentPayments = rentPayments.filter((p) => {
          const pMonths = (p.paymentForMonths || []).map(parseMonthStr).filter(Boolean);
          if (pMonths.length > 0) return pMonths.some((m) => m >= joinMonthStr);
          if (p.paymentDate) {
            return moment(p.paymentDate).utcOffset(IST_OFFSET).format("YYYY-MM") >= joinMonthStr;
          }
          return true;
        });
      }

      // If non-rejoined resident has a genuine onboarding payment/wave-off for (joinMonth - 1)
      // within 35 days of joinDate, start billing from that pre-join month.
      let billingStartMonthStr = joinMonthStr;
      if (!hasServiceHistory && joinMonthStr) {
        const prevJoinMonthStr = moment(joinMonthStr, "YYYY-MM")
          .subtract(1, "month")
          .format("YYYY-MM");
        for (const p of rentPayments) {
          const pTime = p.paymentDate ? new Date(p.paymentDate).getTime() : NaN;
          const nearJoin = !Number.isNaN(pTime) && Math.abs(pTime - joinTime) <= 35 * 24 * 3600 * 1000;
          if (!nearJoin) continue;
          for (const mRaw of p.paymentForMonths || []) {
            if (parseMonthStr(mRaw) === prevJoinMonthStr) {
              billingStartMonthStr = prevJoinMonthStr;
            }
          }
        }
      }

      const sumCredits = (list) =>
        list.reduce(
          (acc, p) => {
            const amt = Number(p.amount || 0);
            const waveOff = Number(p.waveOffAmount || 0);
            const ref = Number(p.referralAmountUsed || 0);
            acc.amountPaid += amt;
            acc.waveOff += waveOff;
            acc.referral += ref;
            acc.collected += amt + ref;
            acc.totalCredit += amt + waveOff + ref;
            if (p.status === "Pending") acc.pendingStatusCount += 1;
            return acc;
          },
          { amountPaid: 0, waveOff: 0, referral: 0, collected: 0, totalCredit: 0, pendingStatusCount: 0 },
        );

      const collectedByNameStats = sumCredits(nameMatchedPayments);
      const collectedByIdStats = sumCredits(idMatchedPayments);
      const collected = sumCredits(rentPayments);

      // Build month -> historical rent rate map from payments (captures past rent revisions),
      // falling back to nearest later known rate or current monthlyRent.
      const monthRateMap = new Map();
      const sortedRentPayments = [...rentPayments].sort(
        (x, y) => new Date(x.paymentDate || 0) - new Date(y.paymentDate || 0),
      );
      for (const p of sortedRentPayments) {
        const pRent = Number(p.rent || 0);
        if (pRent <= 0) continue;
        for (const mRaw of p.paymentForMonths || []) {
          const mStr = parseMonthStr(mRaw);
          if (mStr && mStr >= billingStartMonthStr) {
            monthRateMap.set(mStr, pRent);
          }
        }
      }
      const knownRateMonths = Array.from(monthRateMap.keys()).sort();
      const getRateForMonth = (mStr) => {
        if (monthRateMap.has(mStr)) return monthRateMap.get(mStr);
        for (const k of knownRateMonths) {
          if (k > mStr) return monthRateMap.get(k);
        }
        return monthlyRent;
      };

      // Rent calculation: 1st of every month from billingStartMonthStr through currentMonthStr
      let monthsDue = 0;
      let grossRentToBeCollected = 0;
      const monthIter = moment(billingStartMonthStr, "YYYY-MM");
      const currentMonthMoment = moment(currentMonthStr, "YYYY-MM");
      while (monthIter.isSameOrBefore(currentMonthMoment, "month")) {
        grossRentToBeCollected += getRateForMonth(monthIter.format("YYYY-MM"));
        monthsDue += 1;
        monthIter.add(1, "month");
      }

      const totalWaveOffAmount = collected.waveOff;
      const rentToBeCollected = Math.max(0, grossRentToBeCollected - totalWaveOffAmount);
      const totalCollected = collected.collected;
      const totalRentCredit = collected.totalCredit;
      const calculatedPendingRent = Math.max(0, rentToBeCollected - totalCollected);
      const advanceCredit = Math.max(0, totalCollected - rentToBeCollected);

      // Expected clearedTillMonth calculation:
      // Walk month-by-month from billingStartMonthStr using each month's historical rent rate.
      let remainingCredit = totalRentCredit;
      let clearedMonthMoment = moment(billingStartMonthStr, "YYYY-MM").subtract(1, "month");
      const walkMonth = moment(billingStartMonthStr, "YYYY-MM");
      for (let guard = 0; guard < 120; guard++) {
        const rate = getRateForMonth(walkMonth.format("YYYY-MM"));
        if (rate <= 0 || remainingCredit < rate) break;
        remainingCredit -= rate;
        clearedMonthMoment = walkMonth.clone();
        walkMonth.add(1, "month");
      }
      const expectedClearedTillMonth = clearedMonthMoment.format("YYYY-MM");
      const expectedPaymentStatus = calculatedPendingRent === 0 ? "paid" : "pending";

      // Current DB values
      const dbPendingRent = Number(user.financialDetails?.pendingRent ?? 0);
      const dbPendingAmount = Number(user.financialDetails?.pendingAmount ?? 0);
      const dbClearedTillMonth = user.financialDetails?.clearedTillMonth || "";
      const dbPaymentStatus = user.paymentStatus || "";

      const issues = [];
      if (dbPendingRent !== calculatedPendingRent) {
        issues.push("PENDING_RENT_MISMATCH");
      }
      if (dbPendingAmount !== calculatedPendingRent) {
        issues.push("PENDING_AMOUNT_MISMATCH");
      }
      if (dbClearedTillMonth !== expectedClearedTillMonth) {
        issues.push("CLEARED_TILL_MONTH_MISMATCH");
      }
      if (finMonthlyRent > 0 && stayMonthlyRent > 0 && finMonthlyRent !== stayMonthlyRent) {
        issues.push("MONTHLY_RENT_FIELD_MISMATCH");
      }
      if (finMonthlyRent <= 0 && stayMonthlyRent > 0) {
        issues.push("FIN_MONTHLY_RENT_MISSING");
      }
      if (dbPaymentStatus !== expectedPaymentStatus) {
        issues.push("PAYMENT_STATUS_MISMATCH");
      }
      if (hasDuplicateName) {
        issues.push("DUPLICATE_USER_NAME_FALLBACK_TO_ID");
      }
      if (nameHasOtherUserIds && !hasDuplicateName) {
        issues.push("PAYMENT_NAME_VS_USERID_MISMATCH");
      }
      if (hasServiceHistory) {
        issues.push("HAS_REJOIN_SERVICE_HISTORY");
      }

      const pendingVariance = dbPendingRent - calculatedPendingRent;
      let pendingDifferenceAction = "0 (Matched)";
      if (calculatedPendingRent > dbPendingRent) {
        pendingDifferenceAction = `${calculatedPendingRent - dbPendingRent} to be collected`;
      } else if (dbPendingRent > calculatedPendingRent) {
        pendingDifferenceAction = `${dbPendingRent - calculatedPendingRent} to be reduced from the pending`;
      }

      totalGrossRentAll += grossRentToBeCollected;
      totalWaveOffAll += totalWaveOffAmount;
      totalRentToCollectAll += rentToBeCollected;
      totalCollectedAll += totalCollected;
      totalCalculatedPendingAll += calculatedPendingRent;
      totalDbPendingAll += dbPendingRent;

      const record = {
        _id: user._id.toString(),
        userId: user.userId || "",
        name: user.name || "",
        contact: user.contact || "",
        propertyName: user.stayDetails?.propertyName || "",
        roomNumber: user.stayDetails?.roomNumber || "",
        joinDate: moment(joinDate).utcOffset(IST_OFFSET).format("YYYY-MM-DD"),
        joinMonth: joinMonthStr,
        auditedTillMonth: currentMonthStr,
        monthsDue,
        monthlyRent,
        finMonthlyRent,
        stayMonthlyRent,
        grossRentToBeCollected,
        totalWaveOffAmount,
        rentToBeCollected,
        paymentCount: rentPayments.length,
        excludedMigratedDepositCount: excludedDepositPaymentIds.size,
        excludedMigratedDepositAmount,
        paymentCountByName: nameMatchedPayments.length,
        paymentCountByUserId: idMatchedPayments.length,
        pendingStatusPaymentCount: collected.pendingStatusCount,
        amountPaid: collected.amountPaid,
        waveOffAmount: totalWaveOffAmount,
        referralAmountUsed: collected.referral,
        totalCollected,
        collectedByName: collectedByNameStats.collected,
        collectedByUserId: collectedByIdStats.collected,
        waveOffByName: collectedByNameStats.waveOff,
        waveOffByUserId: collectedByIdStats.waveOff,
        calculatedPendingRent,
        advanceCredit,
        dbPendingRent,
        dbPendingAmount,
        pendingVariance,
        pendingDifferenceAction,
        expectedClearedTillMonth,
        dbClearedTillMonth: dbClearedTillMonth || "NOT_SET",
        expectedPaymentStatus,
        dbPaymentStatus,
        issues,
        actionTaken: "NONE",
      };

      const requiresUpdate = issues.some((code) =>
        [
          "PENDING_RENT_MISMATCH",
          "PENDING_AMOUNT_MISMATCH",
          "CLEARED_TILL_MONTH_MISMATCH",
          "FIN_MONTHLY_RENT_MISSING",
          "PAYMENT_STATUS_MISMATCH",
        ].includes(code),
      );

      if (requiresUpdate) {
        const unsafeForAutoFix =
          hasDuplicateName ||
          nameHasOtherUserIds ||
          (hasServiceHistory && !includeRejoined);

        if (!dryRun && !unsafeForAutoFix) {
          const expectedNextDueDate = moment(expectedClearedTillMonth, "YYYY-MM")
            .utcOffset(IST_OFFSET)
            .add(1, "month")
            .startOf("month")
            .toDate();

          const updatePayload = {
            "financialDetails.pendingRent": calculatedPendingRent,
            "financialDetails.pendingAmount": calculatedPendingRent,
            "financialDetails.clearedTillMonth": expectedClearedTillMonth,
            "financialDetails.nextDueDate": expectedNextDueDate,
            paymentStatus: expectedPaymentStatus,
          };
          if (finMonthlyRent <= 0 && stayMonthlyRent > 0) {
            updatePayload["financialDetails.monthlyRent"] = stayMonthlyRent;
          }

          await User.updateOne({ _id: user._id }, { $set: updatePayload });
          record.actionTaken = "UPDATED";
          updatedCount++;
        } else if (!dryRun && unsafeForAutoFix) {
          record.actionTaken = "SKIPPED_MANUAL_REVIEW";
        } else {
          record.actionTaken = "DRY_RUN_WOULD_UPDATE";
        }

        wrongUsers.push(record);
      } else {
        matchedUsers.push(record);
      }
    }

    const summary = {
      mode: dryRun ? "DRY_RUN" : "LIVE_RUN",
      referenceDateIst: referenceMoment.format("YYYY-MM-DD"),
      totalNonVacatedUsers: targetUsers.length,
      monthlyUsersAudited: matchedUsers.length + wrongUsers.length,
      usersMatched: matchedUsers.length,
      usersWithWrongData: wrongUsers.length,
      usersSkipped: skippedUsers.length,
      usersUpdatedInDb: updatedCount,
      totals: {
        grossRentBeforeWaveOff: totalGrossRentAll,
        totalWaveOffAmount: totalWaveOffAll,
        rentToBeCollected: totalRentToCollectAll,
        totalCollected: totalCollectedAll,
        calculatedPendingRent: totalCalculatedPendingAll,
        dbPendingRent: totalDbPendingAll,
        totalVariance: totalDbPendingAll - totalCalculatedPendingAll,
      },
    };

    let reportPaths = null;
    if (writeReports) {
      fs.mkdirSync(outDir, { recursive: true });
      const ts = moment().utcOffset(IST_OFFSET).format("YYYY-MM-DD_HH-mm-ss");
      const jsonPath = path.join(outDir, `rent-audit-${ts}.json`);
      const csvPath = path.join(outDir, `rent-audit-${ts}.csv`);

      fs.writeFileSync(
        jsonPath,
        JSON.stringify({ summary, wrongUsers, skippedUsers }, null, 2),
      );

      const headers = [
        "Name",
        "UserId",
        "ObjectId",
        "Contact",
        "Property",
        "Room",
        "JoinDate",
        "MonthsDue",
        "MonthlyRent",
        "GrossRentBeforeWaveOff",
        "TotalWaiveOffAmount",
        "RentToBeCollected",
        "PaymentCount",
        "ExcludedMigratedDepositCount",
        "ExcludedMigratedDepositAmount",
        "PaymentCountByName",
        "PaymentCountByUserId",
        "PendingStatusPaymentCount",
        "AmountPaid",
        "ReferralUsed",
        "TotalCollected",
        "CollectedByName",
        "CollectedByUserId",
        "CalculatedPendingRent",
        "DbPendingRent",
        "PendingVariance",
        "PendingDifferenceAction",
        "ExpectedClearedTillMonth",
        "DbClearedTillMonth",
        "ExpectedPaymentStatus",
        "DbPaymentStatus",
        "Issues",
        "ActionTaken",
      ];

      const csvLines = [headers.map(csvEscape).join(",")];
      for (const r of wrongUsers) {
        csvLines.push(
          [
            r.name,
            r.userId,
            r._id,
            r.contact,
            r.propertyName,
            r.roomNumber,
            r.joinDate,
            r.monthsDue,
            r.monthlyRent,
            r.grossRentToBeCollected,
            r.totalWaveOffAmount,
            r.rentToBeCollected,
            r.paymentCount,
            r.excludedMigratedDepositCount,
            r.excludedMigratedDepositAmount,
            r.paymentCountByName,
            r.paymentCountByUserId,
            r.pendingStatusPaymentCount,
            r.amountPaid,
            r.referralAmountUsed,
            r.totalCollected,
            r.collectedByName,
            r.collectedByUserId,
            r.calculatedPendingRent,
            r.dbPendingRent,
            r.pendingVariance,
            r.pendingDifferenceAction,
            r.expectedClearedTillMonth,
            r.dbClearedTillMonth,
            r.expectedPaymentStatus,
            r.dbPaymentStatus,
            r.issues.join(" | "),
            r.actionTaken,
          ]
            .map(csvEscape)
            .join(","),
        );
      }

      fs.writeFileSync(csvPath, csvLines.join("\n"));
      reportPaths = { jsonPath, csvPath };
    }

    return { summary, wrongUsers, matchedUsers, skippedUsers, reportPaths };
  } finally {
    await Promise.all([
      userConn ? userConn.close() : Promise.resolve(),
      accountsConn ? accountsConn.close() : Promise.resolve(),
    ]);
  }
}

// CLI entry point:
//   node db-rent-audit.js            -> Dry run (no DB writes)
//   node db-rent-audit.js --live     -> Real run (updates DB)
const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const args = process.argv.slice(2);
  const dryRun = !args.includes("--live");
  const includeRejoined = args.includes("--include-rejoined");
  const userArg = args.find((a) => a.startsWith("--user="));
  const asOfArg = args.find((a) => a.startsWith("--as-of="));

  const userNameFilter = userArg ? userArg.split("=").slice(1).join("=") : null;
  const asOfDate = asOfArg ? asOfArg.split("=").slice(1).join("=") : null;

  console.log("=================================================================");
  console.log(`User Rent Cross-Check Audit | Mode: ${dryRun ? "DRY RUN (Read-Only)" : "LIVE RUN (DB Write Enabled)"}`);
  console.log("=================================================================");

  auditAndFixUserFinancials({
    dryRun,
    userNameFilter,
    asOfDate,
    includeRejoined,
  })
    .then(({ summary, wrongUsers, reportPaths }) => {
      console.log("\n--- SUMMARY ---");
      console.table(summary);
      console.log("\n--- FINANCIAL TOTALS ---");
      console.table(summary.totals);

      if (wrongUsers.length > 0) {
        console.log(`\n--- USERS WITH WRONG / FLAGGED DATA (${wrongUsers.length}) ---`);
        console.table(
          wrongUsers.map((u) => ({
            Name: u.name,
            UserId: u.userId,
            JoinDate: u.joinDate,
            Months: u.monthsDue,
            MonthlyRent: u.monthlyRent,
            GrossRent: u.grossRentToBeCollected,
            WaiveOff: u.totalWaveOffAmount,
            ToCollect: u.rentToBeCollected,
            Collected: u.totalCollected,
            CalcPending: u.calculatedPendingRent,
            DbPending: u.dbPendingRent,
            PendingDiff: u.pendingDifferenceAction,
            ExpCleared: u.expectedClearedTillMonth,
            DbCleared: u.dbClearedTillMonth,
            Issues: u.issues.join(", "),
            Action: u.actionTaken,
          })),
        );
      } else {
        console.log("\nAll audited monthly users match expected rent and clearedTillMonth!");
      }

      if (reportPaths) {
        console.log(`\nReports saved:\n- CSV : ${reportPaths.csvPath}\n- JSON: ${reportPaths.jsonPath}`);
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error("Audit failed:", err);
      process.exit(1);
    });
}
