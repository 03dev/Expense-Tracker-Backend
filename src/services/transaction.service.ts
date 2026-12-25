import { BadRequestError } from "../errors/BadRequestError";
import { NotFoundError } from "../errors/NotFoundError";
import { categoryRepository } from "../repositories/category.repository";
import { notificationRepository } from "../repositories/notification.repository";
import { transactionRepository } from "../repositories/transaction.repository";
import { budgetRepository } from "../repositories/budget.repository";
import { NotificationType, Prisma } from "@prisma/client";
import {
  TransactionQueryParams,
  CreateTransactionInput,
  UpdateTransactionInput,
} from "../validators/transaction.validator";
import { logger } from "../utils/logger";
import { deleteImage, uploadImage } from "../utils/cloudinary.utils";
import { parseBankMessage } from "../utils/parseBankMessage";
import { categorizeMerchant } from "../utils/categorizeMerchant";
import { CategoryService } from "./category.service";

const createTransactionService = async (userId: string, data: CreateTransactionInput, receiptBuffer?: Buffer) => {
  const category = await categoryRepository.getCategoryById(data.categoryId, userId);
  if (!category) throw new NotFoundError("Category not found");

  let receiptUrl: string | undefined;
  if (receiptBuffer) {
    receiptUrl = await uploadImage(receiptBuffer, "receipts", undefined, [{ quality: "auto" }]);
  }

  const transaction = await transactionRepository.createTransaction(userId, {
    ...data,
    ...(receiptUrl && { receiptUrl }),
  });

  await notificationRepository.createNotification(userId, {
    title: "Transaction Added",
    message: `${data.type === "INCOME" ? "💰" : "💸"} ${data.type} of ₹${data.amount}${data.merchant ? ` at ${data.merchant}` : ""} recorded`,
    type: NotificationType.TRANSACTION_CREATED,
  });

  // Budget alerts only apply to expense transactions
  if (data.type === "EXPENSE") {
    await checkBudgetAlert(
      userId,
      data.categoryId,
      category.name,
      Number(data.amount),
      new Date(data.date),
    );
  }

  logger.info(`Transaction created`, { userId, amount: data.amount, type: data.type });
  return transaction;
};

const checkBudgetAlert = async (
  userId: string,
  categoryId: string,
  categoryName: string,
  transactionAmount: number,
  date: Date,
) => {
  const month = date.getMonth() + 1;
  const year = date.getFullYear();

  const budget = await budgetRepository.findExistingBudget(userId, categoryId, month, year);
  if (!budget) return;

  const startOfMonth = new Date(year, month - 1, 1);
  const endOfMonth = new Date(year, month, 1); // exclusive upper bound

  const totalSpent = await transactionRepository.sumExpensesByCategory(
    userId,
    categoryId,
    startOfMonth,
    endOfMonth,
  );

  const budgetAmount = Number(budget.amount);
  const percentage = (totalSpent / budgetAmount) * 100;
  // Infer the spend just before this transaction to detect threshold crossings
  const previousPercentage = ((totalSpent - transactionAmount) / budgetAmount) * 100;

  // Only notify when the threshold is crossed for the first time, not on every transaction above it
  if (previousPercentage < 80 && percentage >= 80 && percentage < 100) {
    await notificationRepository.createNotification(userId, {
      title: "Budget Alert",
      message: `You've used ${percentage.toFixed(0)}% of your ${categoryName} budget this month`,
      type: NotificationType.BUDGET_ALERT,
    });
  }

  if (previousPercentage < 100 && percentage >= 100) {
    await notificationRepository.createNotification(userId, {
      title: "Budget Exceeded",
      message: `You've exceeded your ${categoryName} budget by ₹${(totalSpent - budgetAmount).toFixed(2)}`,
      type: NotificationType.BUDGET_EXCEEDED,
    });
  }
};

const getTransactionsService = async (userId: string, filters: TransactionQueryParams) => {
  return transactionRepository.getTransactions(userId, filters);
};

const getTransactionByIdService = async (id: string, userId: string) => {
  const transaction = await transactionRepository.getTransactionById(id, userId);
  if (!transaction) throw new NotFoundError("Transaction not found");
  return transaction;
};

const updateTransactionService = async (
  id: string,
  userId: string,
  data: UpdateTransactionInput,
) => {
  const transaction = await transactionRepository.getTransactionById(id, userId);
  if (!transaction) throw new NotFoundError("Transaction not found");

  if (data.categoryId) {
    const category = await categoryRepository.getCategoryById(data.categoryId, userId);
    if (!category) throw new NotFoundError("Category not found");
  }

  return transactionRepository.updateTransaction(id, userId, data);
};

const deleteTransactionService = async (id: string, userId: string) => {
  const transaction = await transactionRepository.getTransactionById(id, userId);
  if (!transaction) throw new NotFoundError("Transaction not found");

  await transactionRepository.deleteTransaction(id, userId);

  await notificationRepository.createNotification(userId, {
    title: "Transaction Deleted",
    message: `Transaction of ₹${transaction.amount} has been deleted`,
    type: NotificationType.TRANSACTION_DELETED,
  });

  logger.info(`Transaction deleted`, { userId, transactionId: id });
};

const deleteReceiptService = async (transactionId: string, userId: string) => {
  const transaction = await transactionRepository.getTransactionById(transactionId, userId);
  if (!transaction) throw new NotFoundError("Transaction not found");
  if (!transaction.receiptUrl) throw new BadRequestError("No receipt to delete");

  await deleteImage(transaction.receiptUrl);
  return transactionRepository.clearReceiptUrl(transactionId, userId);
};

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

// Bank message -> transaction. Safe to call repeatedly with the same message.
const captureTransactionService = async (userId: string, message: string) => {
  // 1. Read the message with our rules
  const parsed = parseBankMessage(message);
  if (!parsed) {
    // Not a bank transaction (OTP, offer...). Return OK so the phone doesn't keep retrying.
    return { captured: false as const, reason: "Message not recognized as a bank transaction" };
  }

  // 2. Cheap early exit for retries: skip the AI call if we've seen this one
  const already = await transactionRepository.findByRefNumber(userId, parsed.refNumber);
  if (already) {
    return { captured: true as const, duplicate: true, transaction: already };
  }

  // 3. Category: ask the AI first, fall back to "Uncategorized"
  const userCategories = (await categoryRepository.getCategories(userId))
    .filter((c) => c.name.toLowerCase() !== "uncategorized")
    .map(({ id, name }) => ({ id, name }));

  const aiCategoryId = await categorizeMerchant(parsed.merchant, parsed.type, userCategories);

  let categoryId: string;
  let categoryName: string;
  if (aiCategoryId) {
    categoryId = aiCategoryId;
    categoryName = userCategories.find((c) => c.id === aiCategoryId)?.name ?? "this category";
  } else {
    const fallback = await CategoryService.getOrCreateByNameService(userId, "Uncategorized", "❓");
    categoryId = fallback.id;
    categoryName = fallback.name;
  }

  // 4. Save. The try/catch wraps ONLY this call, so P2002 from other places never lands here
  let transaction: Awaited<ReturnType<typeof transactionRepository.createCapturedTransaction>>;
  try {
    transaction = await transactionRepository.createCapturedTransaction({
      amount: parsed.amount,
      type: parsed.type,
      merchant: parsed.merchant,
      date: parsed.date,
      userId,
      categoryId,
      refNumber: parsed.refNumber,
      accountLast4: parsed.accountLast4,
      needsReview: aiCategoryId === null,
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Two requests raced. Confirm by asking the database, instead of trusting error.meta.target
      const existing = await transactionRepository.findByRefNumber(userId, parsed.refNumber);
      if (existing) return { captured: true as const, duplicate: true, transaction: existing };
    }
    throw error; // anything else goes to the global error middleware
  }

  // 5. Notifications must never fail a capture that already saved
  try {
    await notificationRepository.createNotification(userId, {
      title: "Transaction Captured 📲",
      message: `${parsed.type === "INCOME" ? "💰" : "💸"} ${parsed.type} of ₹${parsed.amount}${parsed.merchant ? ` at ${parsed.merchant}` : ""} recorded from your bank message`,
      type: NotificationType.TRANSACTION_CREATED,
    });
    if (parsed.type === "EXPENSE") {
      await checkBudgetAlert(userId, categoryId, categoryName, parsed.amount, parsed.date);
    }
  } catch (error) {
    logger.warn("Capture side effects failed", { userId, error });
  }

  logger.info("Transaction captured", { userId, amount: parsed.amount, type: parsed.type });
  return { captured: true as const, duplicate: false, transaction };
};

export const TransactionService = {
  createTransactionService,
  getTransactionsService,
  getTransactionByIdService,
  updateTransactionService,
  deleteTransactionService,
  deleteReceiptService,
  captureTransactionService,
};
