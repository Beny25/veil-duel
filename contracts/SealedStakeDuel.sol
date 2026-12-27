// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint64, externalEuint8, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984Minimal} from "./SealedStakeDuelProof.sol";

/// @title Sealed-Stake Duel — confidential wager duel (Zama track).
/// @notice Two players stake the same public tier amount in an ERC-7984
///         confidential token (BSC testnet demo token: cUSDCMock, labelled
///         honestly — not cUSDT), then play 3 full rounds of encrypted
///         stances (0 Rock, 1 Paper, 2 Scissors). Stances, round scores,
///         effective stakes and payout amounts stay encrypted forever; the
///         only value ever made publicly decryptable is the final result
///         (0 draw, 1 player A, 2 player B), revealed once via the Zama
///         v0.14 public-decryption flow and verified on-chain with
///         FHE.checkSignatures before it is trusted.
/// @dev Design notes: ~/workspace/zama-sealed-tavern/DUEL-DESIGN.md.
///      Payout handles are computed encrypted at seal time, before the
///      result is public, so the finalize caller cannot influence amounts
///      or recipients. ERC-7984 transfers cap silently on insufficient
///      balance, so the contract tracks the *effective* stake that really
///      moved; if either side is short, both effective stakes are refunded
///      regardless of the duel outcome.
contract SealedStakeDuel is ZamaMultiChainConfig {
    enum Phase {
        Open, // created, waiting for player B
        Active, // both staked, rounds in progress
        AwaitingSeal, // 3 rounds done, result not yet sealed
        Sealed, // result publicly decryptable, payout handles computed
        Finalized, // result verified on-chain, payout executed
        Refunded // cancelled / join timeout, stake returned
    }

    struct Duel {
        address playerA;
        address playerB;
        uint64 stakeAmount; // public tier, token base units
        uint64 roundWindow; // seconds per round
        uint64 joinDeadline;
        uint64 roundDeadline;
        Phase phase;
        uint8 currentRound; // 0..2 while Active
        bool submittedA;
        bool submittedB;
        uint8 finalResult; // valid only when Finalized
        euint64 effStakeA; // amount that really moved (encrypted)
        euint64 effStakeB;
        euint8 scoreA; // encrypted round wins
        euint8 scoreB;
        euint8 result; // encrypted 0/1/2, publicly decryptable only in Sealed+
        euint64 payoutA; // encrypted, computed at seal
        euint64 payoutB;
        euint8[3] stancesA; // encrypted, never publicly decryptable
        euint8[3] stancesB;
    }

    IERC7984Minimal public immutable token;
    address public owner;
    bool public paused;
    uint256 public duelCount;

    mapping(uint256 => Duel) private _duels;

    event DuelCreated(uint256 indexed id, address indexed playerA, uint64 stakeAmount, uint64 joinDeadline);
    event DuelJoined(uint256 indexed id, address indexed playerB);
    event StanceSubmitted(uint256 indexed id, uint8 round, address indexed player);
    event RoundResolved(uint256 indexed id, uint8 round); // no winner: scores stay encrypted
    event ResultSealed(uint256 indexed id, euint8 resultHandle);
    event DuelFinalized(uint256 indexed id, uint8 result);
    event DuelRefunded(uint256 indexed id);
    event PausedSet(bool paused);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "only owner");
        _;
    }

    /// @param token_ ERC-7984 confidential token (cUSDCMock on BSC testnet).
    /// @param owner_ duel owner (Beny's main wallet); the deployer keeps no
    ///        control after deployment. Owner can only pause new duels and
    ///        transfer ownership — never touch stakes or payouts.
    constructor(address token_, address owner_) {
        require(token_ != address(0) && owner_ != address(0), "zero address");
        token = IERC7984Minimal(token_);
        owner = owner_;
    }

    // ------------------------------------------------------------------ admin

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ------------------------------------------------------------------ duel flow

    /// @notice Create a duel and pull your encrypted stake. You must first
    ///         setOperator(this, until) on the token (ERC-7984, no allowance).
    /// @dev The encrypted stake input must be bound to (token, address(this)):
    ///      the token's FHE.fromExternal sees this contract as msg.sender.
    function createDuel(
        uint64 stakeAmount,
        externalEuint64 encryptedStake,
        bytes calldata inputProof,
        uint64 joinWindow,
        uint64 roundWindow
    ) external returns (uint256 id) {
        require(!paused, "paused");
        require(stakeAmount > 0, "stake zero");
        require(joinWindow > 0 && roundWindow > 0, "window zero");

        id = duelCount++;
        Duel storage d = _duels[id];
        d.playerA = msg.sender;
        d.stakeAmount = stakeAmount;
        d.roundWindow = roundWindow;
        d.joinDeadline = uint64(block.timestamp) + joinWindow;
        d.phase = Phase.Open;
        d.effStakeA = _pullStake(msg.sender, encryptedStake, inputProof);
        d.scoreA = FHE.asEuint8(0);
        d.scoreB = FHE.asEuint8(0);
        FHE.allowThis(d.scoreA);
        FHE.allowThis(d.scoreB);

        emit DuelCreated(id, msg.sender, stakeAmount, d.joinDeadline);
    }

    /// @notice Join an open duel, staking the same tier amount encrypted.
    function joinDuel(uint256 id, externalEuint64 encryptedStake, bytes calldata inputProof) external {
        Duel storage d = _duels[id];
        require(d.phase == Phase.Open, "not open");
        require(msg.sender != d.playerA, "cannot join own duel");
        require(block.timestamp <= d.joinDeadline, "join deadline passed");

        d.playerB = msg.sender;
        d.effStakeB = _pullStake(msg.sender, encryptedStake, inputProof);
        d.phase = Phase.Active;
        d.currentRound = 0;
        d.roundDeadline = uint64(block.timestamp) + d.roundWindow;

        emit DuelJoined(id, msg.sender);
    }

    /// @notice Submit your encrypted stance for the current round
    ///         (0 Rock, 1 Paper, 2 Scissors; values >2 lose the round,
    ///         evaluated encrypted — never revealed, never reverted on).
    function submitStance(uint256 id, externalEuint8 encryptedStance, bytes calldata inputProof) external {
        Duel storage d = _duels[id];
        require(d.phase == Phase.Active, "not active");
        require(block.timestamp <= d.roundDeadline, "round deadline passed");
        bool isA = msg.sender == d.playerA;
        require(isA || msg.sender == d.playerB, "not a player");
        require(isA ? !d.submittedA : !d.submittedB, "already submitted");

        euint8 stance = FHE.fromExternal(encryptedStance, inputProof);
        FHE.allowThis(stance);
        if (isA) {
            d.stancesA[d.currentRound] = stance;
            d.submittedA = true;
        } else {
            d.stancesB[d.currentRound] = stance;
            d.submittedB = true;
        }
        emit StanceSubmitted(id, d.currentRound, msg.sender);

        if (d.submittedA && d.submittedB) {
            _resolveRound(id, d);
        }
    }

    /// @notice Seal the final result after 3 full rounds. Permissionless:
    ///         the outcome is computed encrypted from the scores, only the
    ///         result handle becomes publicly decryptable, and encrypted
    ///         payout handles are fixed here, before any reveal.
    function sealResult(uint256 id) external {
        Duel storage d = _duels[id];
        require(d.phase == Phase.AwaitingSeal, "not awaiting seal");

        ebool aWins = FHE.gt(d.scoreA, d.scoreB);
        ebool bWins = FHE.lt(d.scoreA, d.scoreB);
        euint8 result = FHE.select(aWins, FHE.asEuint8(1), FHE.select(bWins, FHE.asEuint8(2), FHE.asEuint8(0)));
        _seal(id, d, result);
    }

    /// @notice Finalize with the publicly decrypted result. The KMS
    ///         signatures are verified BEFORE the cleartext is trusted;
    ///         the phase transition makes this one-shot (anti-replay).
    ///         Payout amounts were fixed encrypted at seal time and are
    ///         executed here as confidential transfers to both players
    ///         (the loser receives an encrypted zero — uniform shape).
    function finalizeDuel(uint256 id, uint8 clearResult, bytes calldata decryptionProof) external {
        Duel storage d = _duels[id];
        require(d.phase == Phase.Sealed, "not sealed");

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = euint8.unwrap(d.result);
        FHE.checkSignatures(handles, abi.encode(clearResult), decryptionProof);

        d.phase = Phase.Finalized;
        d.finalResult = clearResult;

        FHE.allowTransient(d.payoutA, address(token));
        token.confidentialTransferFrom(address(this), d.playerA, d.payoutA);
        FHE.allowTransient(d.payoutB, address(token));
        token.confidentialTransferFrom(address(this), d.playerB, d.payoutB);

        emit DuelFinalized(id, clearResult);
    }

    // ------------------------------------------------------------------ exits

    /// @notice Creator cancels while the duel is still open; the effective
    ///         stake returns encrypted.
    function cancelDuel(uint256 id) external {
        Duel storage d = _duels[id];
        require(d.phase == Phase.Open, "not open");
        require(msg.sender == d.playerA, "only creator");
        _refundCreator(id, d);
    }

    /// @notice Nobody joined before the join deadline: refund the creator.
    ///         Permissionless.
    function claimJoinTimeout(uint256 id) external {
        Duel storage d = _duels[id];
        require(d.phase == Phase.Open, "not open");
        require(block.timestamp > d.joinDeadline, "join deadline not passed");
        _refundCreator(id, d);
    }

    /// @notice Round deadline passed with a missing stance. If exactly one
    ///         player submitted, that player wins the duel; if neither did,
    ///         it is a draw. Either way the result goes through the same
    ///         seal -> publicDecrypt -> finalize path; no stance is opened.
    ///         Permissionless.
    function claimStanceTimeout(uint256 id) external {
        Duel storage d = _duels[id];
        require(d.phase == Phase.Active, "not active");
        require(block.timestamp > d.roundDeadline, "round deadline not passed");
        require(!(d.submittedA && d.submittedB), "round already resolved");

        uint8 winner = d.submittedA ? 1 : (d.submittedB ? 2 : 0);
        _seal(id, d, FHE.asEuint8(winner));
    }

    // ------------------------------------------------------------------ views

    function getDuel(uint256 id)
        external
        view
        returns (
            address playerA,
            address playerB,
            uint64 stakeAmount,
            uint64 joinDeadline,
            uint64 roundDeadline,
            Phase phase,
            uint8 currentRound,
            bool submittedA,
            bool submittedB,
            uint8 finalResult
        )
    {
        Duel storage d = _duels[id];
        return (
            d.playerA,
            d.playerB,
            d.stakeAmount,
            d.joinDeadline,
            d.roundDeadline,
            d.phase,
            d.currentRound,
            d.submittedA,
            d.submittedB,
            d.finalResult
        );
    }

    /// @notice Encrypted result handle (ciphertext; publicly decryptable
    ///         only once the duel is Sealed).
    function resultHandle(uint256 id) external view returns (euint8) {
        return _duels[id].result;
    }

    /// @notice Encrypted stance handle for audit/UI. Ciphertext only; the
    ///         ACL allows this contract alone and it is never made publicly
    ///         decryptable.
    function stanceHandle(uint256 id, uint8 round, bool isPlayerA) external view returns (euint8) {
        Duel storage d = _duels[id];
        return isPlayerA ? d.stancesA[round] : d.stancesB[round];
    }

    // ------------------------------------------------------------------ internals

    function _pullStake(address from, externalEuint64 encryptedStake, bytes calldata inputProof)
        internal
        returns (euint64 effStake)
    {
        effStake = token.confidentialTransferFrom(from, address(this), encryptedStake, inputProof);
        FHE.allowThis(effStake);
    }

    function _resolveRound(uint256 id, Duel storage d) internal {
        uint8 round = d.currentRound;
        euint8 a = d.stancesA[round];
        euint8 b = d.stancesB[round];

        ebool aValid = FHE.le(a, uint8(2));
        ebool bValid = FHE.le(b, uint8(2));
        // Rock(0) beats Scissors(2), Paper(1) beats Rock(0), Scissors(2) beats Paper(1).
        ebool aBeats = FHE.or(
            FHE.and(FHE.eq(a, uint8(0)), FHE.eq(b, uint8(2))),
            FHE.or(
                FHE.and(FHE.eq(a, uint8(1)), FHE.eq(b, uint8(0))),
                FHE.and(FHE.eq(a, uint8(2)), FHE.eq(b, uint8(1)))
            )
        );
        ebool bBeats = FHE.or(
            FHE.and(FHE.eq(b, uint8(0)), FHE.eq(a, uint8(2))),
            FHE.or(
                FHE.and(FHE.eq(b, uint8(1)), FHE.eq(a, uint8(0))),
                FHE.and(FHE.eq(b, uint8(2)), FHE.eq(a, uint8(1)))
            )
        );
        // An invalid stance loses the round; two invalid stances draw it.
        ebool aWinsRound = FHE.and(aValid, FHE.or(FHE.not(bValid), aBeats));
        ebool bWinsRound = FHE.and(bValid, FHE.or(FHE.not(aValid), bBeats));

        d.scoreA = FHE.select(aWinsRound, FHE.add(d.scoreA, FHE.asEuint8(1)), d.scoreA);
        d.scoreB = FHE.select(bWinsRound, FHE.add(d.scoreB, FHE.asEuint8(1)), d.scoreB);
        FHE.allowThis(d.scoreA);
        FHE.allowThis(d.scoreB);

        emit RoundResolved(id, round);

        d.submittedA = false;
        d.submittedB = false;
        if (round == 2) {
            d.phase = Phase.AwaitingSeal;
        } else {
            d.currentRound = round + 1;
            d.roundDeadline = uint64(block.timestamp) + d.roundWindow;
        }
    }

    function _seal(uint256 id, Duel storage d, euint8 result) internal {
        d.result = result;
        FHE.allowThis(d.result);

        // Encrypted payout, fixed before the result is public.
        ebool bothFull = FHE.and(FHE.eq(d.effStakeA, d.stakeAmount), FHE.eq(d.effStakeB, d.stakeAmount));
        euint64 pot = FHE.add(d.effStakeA, d.effStakeB);
        ebool aWins = FHE.eq(result, uint8(1));
        ebool bWins = FHE.eq(result, uint8(2));
        euint64 zero = FHE.asEuint64(0);
        euint64 halfPot = FHE.div(pot, uint64(2));

        euint64 winPayoutA = FHE.select(aWins, pot, FHE.select(bWins, zero, halfPot));
        euint64 winPayoutB = FHE.select(bWins, pot, FHE.select(aWins, zero, halfPot));
        // Short stake on either side: refund effective stakes, outcome moot.
        d.payoutA = FHE.select(bothFull, winPayoutA, d.effStakeA);
        d.payoutB = FHE.select(bothFull, winPayoutB, d.effStakeB);
        FHE.allowThis(d.payoutA);
        FHE.allowThis(d.payoutB);

        FHE.makePubliclyDecryptable(d.result);
        d.phase = Phase.Sealed;
        emit ResultSealed(id, d.result);
    }

    function _refundCreator(uint256 id, Duel storage d) internal {
        d.phase = Phase.Refunded;
        FHE.allowTransient(d.effStakeA, address(token));
        token.confidentialTransferFrom(address(this), d.playerA, d.effStakeA);
        emit DuelRefunded(id);
    }
}
