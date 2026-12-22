import { NotFoundError } from "../errors/NotFoundError";
import { CategoryRepository } from "../repositories/category.repository";
import { NotificationRepository } from "../repositories/notification.repository";
import { TransactionRepository } from "../repositories/transaction.repository";
import { NotificationType, Prisma } from "@prisma/client";
import { parseBankMessage } from "../utils/parseBankMessage";
import { categorizeMerchant } from "../utils/categorizeMerchant";
import { CategoryService } from "./category.service";
import {
  TransactionQueryParams,
  CreateTransactionInput,
  UpdateTransactionInput,
} from "../validators/transaction.validator";
import { BudgetRepository } from "../repositories/budget.repository";
import { logger } from "../utils/logger";

const createTransactionService = async (
  userId: string,
  data: CreateTransactionInput,
) => {
  const category = await CategoryRepository.getCategoryById(
    data.categoryId,
    userId,
  );

  if (!category) {
    throw new NotFoundError("Category not found");
  }

  const transaction = await TransactionRepository.createTransaction({
    ...data,
    date: new Date(data.date),
    userId,
  });

  // create notification
  await NotificationRepository.createNotification({
    title: "Transaction Added",
    message: `${data.type === "INCOME" ? "💰" : "💸"} ${data.type} of ₹${data.amount} ${data.merchant ? `at ${data.merchant}` : ""} recorded successfully`,
    type: NotificationType.TRANSACTION_CREATED,
    userId,
  });

  await checkBudgetAlert(userId, data.categoryId, new Date(data.date));
  logger.info(`Transaction created`, {
    userId,
    amount: data.amount,
    type: data.type,
  });

  return transaction;
};

const checkBudgetAlert = async (
  userId: string,
  categoryId: string,
  date: Date,
) => {
  const month = date.getMonth() + 1;
  const year = date.getFullYear();

  // find budget for this category/month/year
  const budget = await BudgetRepository.findExistingBudget(
    userId,
    categoryId,
    month,
    year,
  );
  if (!budget) return;

  // calculate total expense for this category this month
  const category = await CategoryRepository.getCategoryById(categoryId, userId);
  const startOfMonth = new Date(year, month - 1, 1);
  const endOfMonth = new Date(year, month, 0);

  const transactions = await TransactionRepository.getTransactions(userId, {
    categoryId,
    startDate: startOfMonth.toISOString(),
    endDate: endOfMonth.toISOString(),
    page: 1,
    limit: 1000,
    sortOrder: "desc",
  });

  const totalSpent = transactions.transactions
    .filter((t: any) => t.type === "EXPENSE")
    .reduce((sum: number, t: any) => sum + Number(t.amount), 0);

  const budgetAmount = Number(budget.amount);
  const percentage = (totalSpent / budgetAmount) * 100;

  // 80% alert
  if (percentage >= 80 && percentage < 100) {
    await NotificationRepository.createNotification({
      title: "Budget Alert ⚠️",
      message: `You've used ${percentage.toFixed(0)}% of your ${category?.name} budget this month`,
      type: NotificationType.BUDGET_ALERT,
      userId,
    });
  }

  // Exceeded alert
  if (percentage >= 100) {
    await NotificationRepository.createNotification({
      title: "Budget Exceeded 🚨",
      message: `You've exceeded your ${category?.name} budget by ₹${(totalSpent - budgetAmount).toFixed(2)}`,
      type: NotificationType.BUDGET_EXCEEDED,
      userId,
    });
  }
};

const getTransactionsService = async (
  userId: string,
  filters: TransactionQueryParams,
) => {
  return TransactionRepository.getTransactions(userId, filters);
};

const getTransactionByIdService = async (id: string, userId: string) => {
  const transaction = await TransactionRepository.getTransactionById(
    id,
    userId,
  );

  if (!transaction) {
    throw new NotFoundError("No transaction found");
  }

  return transaction;
};

const updateTransactionService = async (
  id: string,
  userId: string,
  data: UpdateTransactionInput,
) => {
  const transaction = await TransactionRepository.getTransactionById(
    id,
    userId,
  );
  if (!transaction) {
    throw new NotFoundError("No transaction found");
  }

  if (data.categoryId) {
    const category = await CategoryRepository.getCategoryById(
      data.categoryId,
      userId,
    );
    if (!category) {
      throw new NotFoundError("No category found");
    }
  }

  return TransactionRepository.updateTransaction({
    ...data,
    date: data.date ? new Date(data.date) : undefined,
    id,
    userId,
  });
};

const deleteTransactionService = async (id: string, userId: string) => {
  const transaction = await TransactionRepository.getTransactionById(
    id,
    userId,
  );

  if (!transaction) {
    throw new NotFoundError("No transaction found");
  }

  await TransactionRepository.deleteTransaction({ id, userId });

  // create notification
  await NotificationRepository.createNotification({
    title: "Transaction Deleted",
    message: `Transaction of ${transaction.amount} has been deleted`,
    type: NotificationType.TRANSACTION_DELETED,
    userId,
  });

  logger.info(`Transaction deleted`, { userId, transactionId: id });
};

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === "P2002";

const captureTransactionService = async (userId: string, message: string) => {
  // Read the message with our rules
  const parsed = parseBankMessage(message);
  if (!parsed) {
    // Not a bank transaction (OTP, offer....) Return OK so the phone doesn't keep trying
    return {
      captured: false as const,
      reason: "Message not recognized as bank transaction",
    };
  }

  // Cheap early exit for retries: skip the AI call if we've seen this one
  const already = await TransactionRepository.findByRefNumber(
    userId,
    parsed.refNumber,
  );
  if (already) {
    return { captured: true as const, duplicate: true, transaction: already };
  }

  // Category: ask the AI first, fall back to "Uncategorized"
  const userCategories = (await CategoryRepository.getCategories(userId))
    .filter((c) => c.name.toLowerCase() !== "uncategorized")
    .map((c) => {
      return {
        id: c.id,
        name: c.name,
      };
    });

  const aiCategoryId = await categorizeMerchant(
    parsed.merchant,
    parsed.type,
    userCategories,
  );
  const categoryId =
    aiCategoryId ??
    (
      await CategoryService.getOrCreateByNameService(
        userId,
        "Uncategorized",
        "❓",
      )
    ).id;

  // Save. The try/catch wraps ONLY this call, sp P2002 from other placesnever lands here
  let transaction: Awaited<
    ReturnType<typeof TransactionRepository.createCapturedTransaction>
  >;
  try {
    transaction = await TransactionRepository.createCapturedTransaction({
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
      // Two requests read. Confirm by asking the datebase, instead of trusting error.meta.target
      const existing = await TransactionRepository.findByRefNumber(
        userId,
        parsed.refNumber,
      );
      if (existing) {
        return {
          captured: true as const,
          duplicate: true,
          transaction: existing,
        };
      }
    }
    throw error; // anything else goes to the global error middleware
  }
  // Notification must never fail a capture that already saved
  try {
    await NotificationRepository.createNotification({
      title: "Transaction Captured 📲",
      message: `${parsed.type === "INCOME" ? "💰" : "💸"} ${parsed.type} of ₹${parsed.amount}${parsed.merchant ? ` at ${parsed.merchant}` : ""} recorded from your bank message`,
      type: NotificationType.TRANSACTION_CREATED,
      userId,
    });
    await checkBudgetAlert(userId, categoryId, parsed.date);
  } catch (error) {
    logger.warn("Capture side effects failed", { userId, error });
  }

  logger.info("Transaction captured", {
    userId,
    amount: parsed.amount,
    type: parsed.type,
  });
  return { captured: true as const, duplicate: false, transaction };
};

export const TransactionService = {
  createTransactionService,
  getTransactionsService,
  getTransactionByIdService,
  updateTransactionService,
  deleteTransactionService,
  captureTransactionService
};
