import express from "express";
import {
  addPettyCashController,
  getPettyCashByManagerController,
  getPettyCashController,
  getPettyCashTransactionsByManagerController,
  transferPettyCashController,
  transferPettyCashModeController,
} from "../../controllers/client/pettyCash.controller.js";
import {isAuthenticated} from "../../middleware/isAuthenticated.js";
import {hasPermission} from "../../middleware/hasPermission.js";
import {PERMISSIONS} from "../../../../../libs/common/permissions.list.js";

const pettyCashRoutes = express.Router();

pettyCashRoutes.use(isAuthenticated);

pettyCashRoutes.post(
  "/add",
  hasPermission(PERMISSIONS.PETTY_CASH_MANAGE),
  addPettyCashController,
);

pettyCashRoutes.post(
  "/transfer",
  hasPermission(PERMISSIONS.PETTY_CASH_MANAGE),
  transferPettyCashController,
);

pettyCashRoutes.post(
  "/transfer-mode",
  hasPermission(PERMISSIONS.PETTY_CASH_MANAGE),
  transferPettyCashModeController,
);

pettyCashRoutes.get(
  "/",
  hasPermission(PERMISSIONS.PETTYCASH_VIEW),
  getPettyCashController,
);

pettyCashRoutes.get(
  "/transaction/:id",
  hasPermission(PERMISSIONS.PETTYCASH_VIEW),
  getPettyCashTransactionsByManagerController,
);

pettyCashRoutes.get(
  "/:id",
  hasPermission(PERMISSIONS.PETTYCASH_VIEW),
  getPettyCashByManagerController,
);

export default pettyCashRoutes;
