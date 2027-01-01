import { expect } from "chai";
import { ethers } from "hardhat";
import { TaskRegistryV2, COMPToken } from "../typechain-types";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { time, loadFixture } from "@nomicfoundation/hardhat-network-helpers";

/**
 * Tests for the COMP payment solvency fix (issue #5).
 *
 * Before the fix, submitTaskWithCOMP collected 90% of the pool (10% discount)
 * while _distributeRewards paid out 100% (full per-node rewards + full refund
 * of unused slots), draining COMP escrowed for other tasks. withdrawCOMPBalance
 * swept the entire balance (including pending escrow) and refundDisputedTask
 * refunded 0 ETH for COMP tasks, locking the escrow forever.
 *
 * After the fix:
 *  - each COMP task tracks its own escrow (the amount actually received),
 *  - nodes are paid escrow / requiredNodes (discount shared pro-rata),
 *  - payout + refund always equals exactly the amount collected,
 *  - withdrawCOMPBalance can only sweep the surplus above pending escrow,
 *  - refundDisputedTask returns the COMP escrow to the requester.
 */
describe("TaskRegistryV2 - COMP solvency (#5)", function () {
  let taskRegistry: TaskRegistryV2;
  let compToken: COMPToken;
  let owner: SignerWithAddress;
  let requester: SignerWithAddress;
  let node1: SignerWithAddress;
  let node2: SignerWithAddress;
  let node3: SignerWithAddress;

  const ONE_DAY = 86400;
  const REWARD_PER_NODE = ethers.parseEther("100"); // 100 COMP wei units
  const REQUIRED_NODES = 3;
  const DISCOUNT_BPS = 1000n; // 10%
  const TOTAL_POOL = REWARD_PER_NODE * BigInt(REQUIRED_NODES); // 300e18
  const COMP_PAID = (TOTAL_POOL * (10000n - DISCOUNT_BPS)) / 10000n; // 270e18
  const PER_NODE = COMP_PAID / BigInt(REQUIRED_NODES); // 90e18

  async function deployFixture() {
    [owner, requester, node1, node2, node3] = await ethers.getSigners();

    const COMPToken = await ethers.getContractFactory("COMPToken");
    compToken = await COMPToken.deploy();

    const TaskRegistryV2 = await ethers.getContractFactory("TaskRegistryV2");
    taskRegistry = await TaskRegistryV2.deploy(await compToken.getAddress());

    // Owner mints COMP to the requester and enables COMP payment mode
    await compToken.addMinter(owner.address);
    await compToken.mint(requester.address, ethers.parseEther("1000"));
    await compToken.connect(requester).approve(
      await taskRegistry.getAddress(),
      ethers.parseEther("1000")
    );
    await taskRegistry.setCompPaymentEnabled(true);

    return { taskRegistry, compToken, owner, requester, node1, node2, node3 };
  }

  async function submitCompTask(consensusType = 0) {
    const { taskRegistry, requester } = await loadFixture(deployFixture);
    const modelHash = ethers.keccak256(ethers.toUtf8Bytes("model-v1"));
    const deadline = (await time.latest()) + ONE_DAY;

    const tx = await taskRegistry
      .connect(requester)
      ["submitTaskWithCOMP(bytes32,bytes32,string,uint256,uint256,uint256,uint8)"](
        modelHash,
        modelHash,
        "{}",
        REWARD_PER_NODE,
        REQUIRED_NODES,
        deadline,
        consensusType
      );
    return { tx, modelHash, deadline };
  }

  describe("Task creation", function () {
    it("should collect only the discounted amount and track escrow", async function () {
      const { taskRegistry, compToken, requester } = await loadFixture(deployFixture);
      const registryAddr = await taskRegistry.getAddress();

      const balanceBefore = await compToken.balanceOf(requester.address);
      await submitCompTask();
      const balanceAfter = await compToken.balanceOf(requester.address);

      // Requester pays 270 (90% of 300), not 300
      expect(balanceBefore - balanceAfter).to.equal(COMP_PAID);

      // Escrow tracked per task and globally
      expect(await taskRegistry.taskCompEscrow(1)).to.equal(COMP_PAID);
      expect(await taskRegistry.taskCompPerNode(1)).to.equal(PER_NODE);
      expect(await taskRegistry.totalCompEscrow()).to.equal(COMP_PAID);

      // Contract holds exactly the escrow
      expect(await compToken.balanceOf(registryAddr)).to.equal(COMP_PAID);
    });

    it("should revert when COMP payment is disabled", async function () {
      const { taskRegistry, requester } = await loadFixture(deployFixture);
      await taskRegistry.setCompPaymentEnabled(false);

      const modelHash = ethers.keccak256(ethers.toUtf8Bytes("model-v1"));
      const deadline = (await time.latest()) + ONE_DAY;

      await expect(
        taskRegistry
          .connect(requester)
          ["submitTaskWithCOMP(bytes32,bytes32,string,uint256,uint256,uint256,uint8)"](
            modelHash,
            modelHash,
            "{}",
            REWARD_PER_NODE,
            REQUIRED_NODES,
            deadline,
            0
          )
      ).to.be.revertedWith("COMP payment not enabled");
    });
  });

  describe("Full consensus (3/3) — no insolvency", function () {
    it("should pay each node escrow/requiredNodes and never drain more than collected", async function () {
      const { taskRegistry, compToken, requester, node1, node2, node3 } =
        await loadFixture(deployFixture);
      const registryAddr = await taskRegistry.getAddress();

      const sameResult = ethers.keccak256(ethers.toUtf8Bytes("same-result"));
      await submitCompTask();

      await taskRegistry.connect(node1).claimTask(1);
      await taskRegistry.connect(node2).claimTask(1);
      await taskRegistry.connect(node3).claimTask(1);

      const registryBefore = await compToken.balanceOf(registryAddr);
      const n1Before = await compToken.balanceOf(node1.address);

      await taskRegistry.connect(node1).submitResult(1, sameResult);
      await taskRegistry.connect(node2).submitResult(1, sameResult);
      await taskRegistry.connect(node3).submitResult(1, sameResult);

      // Nodes each receive 90 (discounted per-node share), not 100
      expect(
        (await compToken.balanceOf(node1.address)) - n1Before
      ).to.equal(PER_NODE);
      expect(await compToken.balanceOf(node2.address)).to.equal(PER_NODE);
      expect(await compToken.balanceOf(node3.address)).to.equal(PER_NODE);

      // Contract paid out exactly the escrow: no deficit taken from other tasks
      expect(registryBefore - (await compToken.balanceOf(registryAddr))).to.equal(
        COMP_PAID
      );

      // Escrow fully released
      expect(await taskRegistry.taskCompEscrow(1)).to.equal(0);
      expect(await taskRegistry.totalCompEscrow()).to.equal(0);

      const task = await taskRegistry.tasks(1);
      expect(task.status).to.equal(3); // Completed
    });

    it("should keep the requester whole: nodes paid + refund equals compPaid", async function () {
      const { taskRegistry, compToken, requester } = await loadFixture(deployFixture);

      const sameResult = ethers.keccak256(ethers.toUtf8Bytes("same-result"));
      await submitCompTask();

      await taskRegistry.connect(node1).claimTask(1);
      await taskRegistry.connect(node2).claimTask(1);
      await taskRegistry.connect(node3).claimTask(1);

      const balanceBefore = await compToken.balanceOf(requester.address);

      await taskRegistry.connect(node1).submitResult(1, sameResult);
      await taskRegistry.connect(node2).submitResult(1, sameResult);
      await taskRegistry.connect(node3).submitResult(1, sameResult);

      const received = (await compToken.balanceOf(requester.address)) - balanceBefore;
      const nodePayouts = PER_NODE * 3n;

      // Total value returned to the ecosystem equals what was collected
      expect(received + nodePayouts).to.equal(COMP_PAID);
    });
  });

  describe("Majority consensus (2/3) — unused slots refunded, no insolvency", function () {
    it("should pay 2 nodes and refund the unused escrow to the requester", async function () {
      const { taskRegistry, compToken, requester } = await loadFixture(deployFixture);
      const registryAddr = await taskRegistry.getAddress();

      const sameResult = ethers.keccak256(ethers.toUtf8Bytes("same-result"));
      const differentResult = ethers.keccak256(ethers.toUtf8Bytes("different-result"));
      await submitCompTask();

      await taskRegistry.connect(node1).claimTask(1);
      await taskRegistry.connect(node2).claimTask(1);
      await taskRegistry.connect(node3).claimTask(1);

      const registryBefore = await compToken.balanceOf(registryAddr);
      const requesterBefore = await compToken.balanceOf(requester.address);

      await taskRegistry.connect(node1).submitResult(1, sameResult);
      await taskRegistry.connect(node2).submitResult(1, sameResult);
      await taskRegistry.connect(node3).submitResult(1, differentResult);

      // 2 nodes paid their discounted share
      expect(await compToken.balanceOf(node1.address)).to.equal(PER_NODE);
      expect(await compToken.balanceOf(node2.address)).to.equal(PER_NODE);
      expect(await compToken.balanceOf(node3.address)).to.equal(0);

      // Unused escrow refunded to requester
      const expectedRefund = COMP_PAID - PER_NODE * 2n;
      expect(
        (await compToken.balanceOf(requester.address)) - requesterBefore
      ).to.equal(expectedRefund);

      // Contract never went below zero for this task
      expect(await compToken.balanceOf(registryAddr)).to.equal(0);
      expect(registryBefore).to.equal(COMP_PAID);
      expect(await taskRegistry.totalCompEscrow()).to.equal(0);
    });
  });

  describe("withdrawCOMPBalance — escrow protected", function () {
    it("should revert while COMP escrow is pending", async function () {
      const { taskRegistry, compToken, owner } = await loadFixture(deployFixture);
      const registryAddr = await taskRegistry.getAddress();

      await submitCompTask();

      // The only COMP in the contract is escrow for task #1
      expect(await compToken.balanceOf(registryAddr)).to.equal(COMP_PAID);
      await expect(
        taskRegistry.connect(owner).withdrawCOMPBalance()
      ).to.be.revertedWith("No withdrawable COMP balance");
    });

    it("should sweep only the surplus above escrow", async function () {
      const { taskRegistry, compToken, owner } = await loadFixture(deployFixture);
      const registryAddr = await taskRegistry.getAddress();

      await submitCompTask();

      // Owner donates extra COMP directly to the contract (surplus)
      const surplus = ethers.parseEther("50");
      await compToken.mint(owner.address, surplus);
      await compToken.connect(owner).transfer(registryAddr, surplus);

      const ownerBefore = await compToken.balanceOf(owner.address);
      await taskRegistry.connect(owner).withdrawCOMPBalance();
      const ownerDelta = (await compToken.balanceOf(owner.address)) - ownerBefore;

      // Only the surplus is withdrawable; escrow stays untouched
      expect(ownerDelta).to.equal(surplus);
      expect(await compToken.balanceOf(registryAddr)).to.equal(COMP_PAID);
      expect(await taskRegistry.totalCompEscrow()).to.equal(COMP_PAID);
    });

    it("should allow full sweep once all COMP tasks completed", async function () {
      const { taskRegistry, compToken, owner } = await loadFixture(deployFixture);
      const registryAddr = await taskRegistry.getAddress();

      const sameResult = ethers.keccak256(ethers.toUtf8Bytes("same-result"));
      await submitCompTask();
      await taskRegistry.connect(node1).claimTask(1);
      await taskRegistry.connect(node2).claimTask(1);
      await taskRegistry.connect(node3).claimTask(1);
      await taskRegistry.connect(node1).submitResult(1, sameResult);
      await taskRegistry.connect(node2).submitResult(1, sameResult);
      await taskRegistry.connect(node3).submitResult(1, sameResult);

      expect(await taskRegistry.totalCompEscrow()).to.equal(0);
      const balance = await compToken.balanceOf(registryAddr);
      expect(balance).to.equal(0);

      // Nothing left to sweep — reverts cleanly
      await expect(
        taskRegistry.connect(owner).withdrawCOMPBalance()
      ).to.be.revertedWith("No withdrawable COMP balance");
    });
  });

  describe("refundDisputedTask — COMP escrow returned", function () {
    it("should refund COMP (not ETH) to the requester after the dispute window", async function () {
      const { taskRegistry, compToken, requester } = await loadFixture(deployFixture);

      const sameResult = ethers.keccak256(ethers.toUtf8Bytes("same-result"));
      const differentResult = ethers.keccak256(ethers.toUtf8Bytes("different-result"));

      // Unanimous task so 2/3 submissions end in dispute
      const { deadline } = await (async () => {
        const { taskRegistry: tr, requester: rq } = { taskRegistry, requester };
        const modelHash = ethers.keccak256(ethers.toUtf8Bytes("model-v1"));
        const dl = (await time.latest()) + ONE_DAY;
        await tr
          .connect(rq)
          ["submitTaskWithCOMP(bytes32,bytes32,string,uint256,uint256,uint256,uint8)"](
            modelHash,
            modelHash,
            "{}",
            REWARD_PER_NODE,
            REQUIRED_NODES,
            dl,
            2 // Unanimous
          );
        return { deadline: dl };
      })();

      await taskRegistry.connect(node1).claimTask(1);
      await taskRegistry.connect(node2).claimTask(1);
      await taskRegistry.connect(node3).claimTask(1);

      await taskRegistry.connect(node1).submitResult(1, sameResult);
      await taskRegistry.connect(node2).submitResult(1, sameResult);
      await taskRegistry.connect(node3).submitResult(1, differentResult);

      const task = await taskRegistry.tasks(1);
      expect(task.status).to.equal(4); // Disputed

      const requesterBefore = await compToken.balanceOf(requester.address);

      await time.increaseTo(deadline + 1);
      await taskRegistry.refundDisputedTask(1);

      // Full COMP escrow returned to the requester
      expect(
        (await compToken.balanceOf(requester.address)) - requesterBefore
      ).to.equal(COMP_PAID);
      expect(await taskRegistry.taskCompEscrow(1)).to.equal(0);
      expect(await taskRegistry.totalCompEscrow()).to.equal(0);

      const updated = await taskRegistry.tasks(1);
      expect(updated.status).to.equal(5); // Cancelled
    });
  });

  describe("Fee-on-transfer COMP token — escrow tracks received amount", function () {
    it("should escrow the actually received amount and stay solvent with burn enabled", async function () {
      const { taskRegistry, compToken, owner, requester, node1, node2, node3 } =
        await loadFixture(deployFixture);

      // Enable the 2% burn on transfers (fee-on-transfer behavior)
      await compToken.enableBurn(true);

      const nominalPaid = COMP_PAID; // 270e18 leaves the requester
      const received = nominalPaid - (nominalPaid * 200n) / 10000n; // 2% burned in transit

      const modelHash = ethers.keccak256(ethers.toUtf8Bytes("model-v1"));
      const deadline = (await time.latest()) + ONE_DAY;
      await taskRegistry
        .connect(requester)
        ["submitTaskWithCOMP(bytes32,bytes32,string,uint256,uint256,uint256,uint8)"](
          modelHash,
          modelHash,
          "{}",
          REWARD_PER_NODE,
          REQUIRED_NODES,
          deadline,
          0
        );

      // Escrow = amount actually received, not the nominal compPaid
      expect(await taskRegistry.taskCompEscrow(1)).to.equal(received);
      expect(await taskRegistry.taskCompPerNode(1)).to.equal(received / 3n);

      const sameResult = ethers.keccak256(ethers.toUtf8Bytes("same-result"));
      await taskRegistry.connect(node1).claimTask(1);
      await taskRegistry.connect(node2).claimTask(1);
      await taskRegistry.connect(node3).claimTask(1);
      await taskRegistry.connect(node1).submitResult(1, sameResult);
      await taskRegistry.connect(node2).submitResult(1, sameResult);
      await taskRegistry.connect(node3).submitResult(1, sameResult);

      // Task completed with no shortfall: contract balance is zero, escrow released
      expect(await compToken.balanceOf(await taskRegistry.getAddress())).to.equal(0);
      expect(await taskRegistry.totalCompEscrow()).to.equal(0);
    });
  });
});